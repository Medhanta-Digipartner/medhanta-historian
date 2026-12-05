import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Sql, Tx } from '../db.js';
import { audit, contentHash } from '../audit.js';
import { SESSION_COOKIE, asPermissions, newSessionId, requirePermission, sessionKey, withBaseRight, BASE,
  type Permission, type SessionUser } from '../auth.js';
import { challengeOf, newVerifier, type SignOn } from '../signon.js';

// Sign-on through core (PL-01) and e-signatures with re-authentication (PL-05, Part 11 §11.200(a)).
// /login -> core -> /cb. A signature: POST /api/sign (what + reason) -> browser to /sign/<id> -> core with prompt=login
// -> /cb -> the re-authenticated person must be the one who asked -> the signed action runs in one transaction with
// its signature row (meaning, reason, hash of the content).

const PENDING_COOKIE = 'hsignon';
const PENDING_SECONDS = 600;
const SIGN_MINUTES = 10;

// A simulated plant's pages carry the same simulated-data bar as the screens.
const SIM_BAR = '<div class="sim-banner" role="note" style="position:fixed;top:0;left:0;right:0;background:#6b4a12;color:#fff;text-align:center;font-weight:600;padding:4px 16px;font-size:0.9rem">Simulated demo data · fictional plant</div>';
const page = (title: string, text: string, simulated = false) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#333}a{color:#1c7ed6}</style>
</head><body>${simulated ? SIM_BAR : ''}<h1>${title}</h1><p>${text}</p><p><a href="/">Back</a></p></body></html>`;

/** A signed action: checks the payload, does the change, returns what the browser should see. */
export interface SignedAction {
  permission: Permission;
  meaning: string;                    // shown on the record: what the signature means
  objectType: string;
  /** Validates and describes the content before re-authentication (so the person sees what they sign). */
  prepare(q: Sql, payload: unknown): Promise<{ objectId: string; content: unknown; summary: string }>;
  /** Runs after re-authentication, in the same transaction as the signature row. */
  apply(tx: Tx, user: SessionUser, payload: unknown, signatureId: number): Promise<unknown>;
}
export const signedActions = new Map<string, SignedAction>();

export function authRoutes(app: FastifyInstance, sql: Sql, signOn: SignOn) {
  const startSignOn = (reply: import('fastify').FastifyReply, state: string, extra: { loginHint?: string; prompt?: 'login' } = {}) => {
    const verifier = newVerifier();
    void reply.setCookie(PENDING_COOKIE, `${state}.${verifier}`, { path: '/cb', httpOnly: true, sameSite: 'lax', secure: app.cookieSecure, maxAge: PENDING_SECONDS });
    return reply.redirect(signOn.authUrl({ state, challenge: challengeOf(verifier), ...extra }));
  };

  app.get('/login', async (req, reply) => {
    const q = z.object({ login_hint: z.string().max(40).optional() }).safeParse(req.query);
    return startSignOn(reply, newVerifier(), { loginHint: q.success ? q.data.login_hint : undefined });
  });

  app.get('/cb', async (req, reply) => {
    const q = z.object({ code: z.string().min(1), state: z.string().min(1) }).safeParse(req.query);
    const [state, verifier] = (req.cookies[PENDING_COOKIE] ?? '').split('.');
    void reply.clearCookie(PENDING_COOKIE, { path: '/cb' });
    if (!q.success || !state || !verifier || state !== q.data.state) {
      return reply.code(400).type('text/html').send(page('Sign-in expired', 'This sign-in link is no longer valid. <a href="/login">Sign in again</a>.', app.simulated));
    }
    let who;
    try {
      who = await signOn.exchange(q.data.code, verifier);
    } catch {
      return reply.code(401).type('text/html').send(page('Sign-in failed', 'The sign-in service did not confirm who you are.', app.simulated));
    }
    if (state.startsWith('sign~')) return finishSignature(state.slice(5), who.sub, reply);

    const permissions = withBaseRight(asPermissions(who.permissions));
    const name = who.name.trim() || who.login;
    const out = await sql.begin(async (tx) => {
      if (!/^[a-z0-9._-]{3,40}$/.test(who.login)) return { refused: 'login' as const };
      const [u] = await tx<{ id: number }[]>`
        insert into users (employee_id, username, full_name) values (${who.sub}, ${who.login}, ${name})
        on conflict (employee_id) do update set last_login_at = now(), full_name = excluded.full_name returning id::int`;
      if (!permissions.includes(BASE)) {
        await audit(tx, { actor: { id: u!.id, fullName: name }, action: 'login.refused', objectType: 'user', objectId: u!.id, reason: 'no historian permission' });
        return { refused: 'permission' as const };
      }
      const sid = newSessionId();
      await tx`insert into sessions (id, user_id, permissions, refresh_token, id_token)
               values (${sessionKey(sid)}, ${u!.id}, ${permissions}, ${who.refreshToken ?? null}, ${who.idToken ?? null})`;
      await audit(tx, { actor: { id: u!.id, fullName: name }, action: 'login', objectType: 'user', objectId: u!.id, new: { permissions } });
      return { sid };
    }).catch((e: { code?: string }) => {
      if (e.code === '23505' || e.code === '23514') return { refused: 'login' as const };
      throw e;
    });
    if ('refused' in out) {
      return reply.code(403).type('text/html').send(out.refused === 'permission'
        ? page('No access', 'You have no right to use the historian. Ask your administrator.', app.simulated)
        : page('Login cannot be used', 'This login cannot be used here. Ask your administrator.', app.simulated));
    }
    void reply.setCookie(SESSION_COOKIE, out.sid, { path: '/', httpOnly: true, sameSite: 'strict', secure: app.cookieSecure });
    return reply.redirect('/');
  });

  app.post('/api/logout', async (req, reply) => {
    let idToken: string | null = null;
    const sid = req.cookies[SESSION_COOKIE];
    if (sid) {
      const [s] = await sql<{ id_token: string | null }[]>`delete from sessions where id = ${sessionKey(sid)} returning id_token`;
      idToken = s?.id_token ?? null;
    }
    void reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true, logoutUrl: signOn.logoutUrl(idToken) };
  });

  // OIDC Back-Channel Logout 1.0: core posts a signed logout token when the person signs out at core; every historian
  // session of that person ends at once (shared terminals, PL-01). Not under /api: a form post, server to server.
  app.register(async (inst) => {
    inst.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, new URLSearchParams(String(body))));
    inst.post('/backchannel-logout', async (req, reply) => {
      void reply.header('cache-control', 'no-store');
      const token = req.body instanceof URLSearchParams ? req.body.get('logout_token') : null;
      let who: { sub: string };
      try {
        if (!token) throw new Error('no logout token');
        who = await signOn.verifyLogoutToken(token);
      } catch {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      await sql.begin(async (tx) => {
        const ended = await tx<{ user_id: number; full_name: string }[]>`
          delete from sessions s using users u where u.id = s.user_id and u.employee_id = ${who.sub} returning s.user_id::int, u.full_name`;
        if (ended[0]) await audit(tx, { actor: { id: ended[0].user_id, fullName: ended[0].full_name }, action: 'logout', objectType: 'user',
          objectId: ended[0].user_id, reason: `signed out at Medhanta core (${ended.length} session${ended.length === 1 ? '' : 's'} ended)` });
      });
      return reply.code(200).send();
    });
  });

  app.get('/api/me', { preHandler: requirePermission() }, async (req) => {
    const u = req.user!;
    return { id: u.id, username: u.username, fullName: u.fullName, permissions: u.permissions };
  });

  // ---- e-signature ----
  app.post('/api/sign', { preHandler: requirePermission() }, async (req, reply) => {
    const b = z.object({ action: z.string(), payload: z.unknown(), reason: z.string().trim().min(3).max(500) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid', problems: ['Give what to sign and a reason (3+ characters).'] });
    const act = signedActions.get(b.data.action);
    if (!act) return reply.code(400).send({ error: 'unknown_action' });
    if (!req.user!.permissions.includes(act.permission)) return reply.code(403).send({ error: 'forbidden' });
    const prep = await act.prepare(sql, b.data.payload);
    const id = randomBytes(18).toString('base64url');
    await sql`insert into sign_requests (id, user_id, action, payload)
              values (${id}, ${req.user!.id}, ${b.data.action}, ${sql.json({ payload: b.data.payload, reason: b.data.reason } as never)})`;
    return { id, url: `/sign/${id}`, meaning: act.meaning, summary: prep.summary };
  });

  app.get<{ Params: { id: string } }>('/sign/:id', async (req, reply) => {
    const [r] = await sql<{ id: string }[]>`select id from sign_requests where id = ${req.params.id} and done_at is null
      and created_at > now() - make_interval(mins => ${SIGN_MINUTES})`;
    if (!r) return reply.code(400).type('text/html').send(page('Signature expired', 'Start the signature again.', app.simulated));
    return startSignOn(reply, `sign~${r.id}`, { prompt: 'login' });
  });

  app.get<{ Params: { id: string } }>('/api/sign/:id', { preHandler: requirePermission() }, async (req, reply) => {
    const [r] = await sql<{ done_at: Date | null; outcome: unknown }[]>`
      select done_at, outcome from sign_requests where id = ${req.params.id} and user_id = ${req.user!.id}`;
    if (!r) return reply.code(404).send({ error: 'not_found' });
    return { done: !!r.done_at, outcome: r.outcome };
  });

  async function finishSignature(id: string, sub: string, reply: import('fastify').FastifyReply) {
    const done = (title: string, text: string, code = 400) => reply.code(code).type('text/html').send(page(title, text, app.simulated));
    const [r] = await sql<{ user_id: number; action: string; payload: { payload: unknown; reason: string }; employee_id: string; full_name: string; username: string }[]>`
      select s.user_id::int, s.action, s.payload, u.employee_id::text, u.full_name, u.username from sign_requests s join users u on u.id = s.user_id
      where s.id = ${id} and s.done_at is null and s.created_at > now() - make_interval(mins => ${SIGN_MINUTES})`;
    if (!r) return done('Signature expired', 'Start the signature again.');
    // PL-05: the person who re-authenticated must be the person who asked to sign.
    if (r.employee_id !== sub) {
      await sql`update sign_requests set done_at = now(), outcome = ${sql.json({ ok: false, error: 'different person' } as never)} where id = ${id}`;
      return done('Signature refused', 'The person who signed in is not the person who started the signature.', 403);
    }
    const act = signedActions.get(r.action)!;
    // The right is checked again from the live session codes of the signer.
    const [s] = await sql<{ permissions: string[] }[]>`select permissions from sessions where user_id = ${r.user_id}
      and last_seen_at > now() - interval '30 minutes' order by last_seen_at desc limit 1`;
    const perms = asPermissions(s?.permissions ?? []);
    if (!perms.includes(act.permission)) return done('Signature refused', 'You do not have the right for this signature.', 403);
    const user: SessionUser = { id: r.user_id, username: r.username, fullName: r.full_name, employeeId: r.employee_id, permissions: perms, sessionId: '' };
    try {
      const outcome = await sql.begin(async (tx) => {
        const prep = await act.prepare(tx as unknown as Sql, r.payload.payload);
        const [sig] = await tx<{ id: number }[]>`
          insert into signatures (user_id, signer_name, meaning, object_type, object_id, reason, content_hash)
          values (${r.user_id}, ${r.full_name}, ${act.meaning}, ${act.objectType}, ${prep.objectId}, ${r.payload.reason}, ${contentHash(prep.content)})
          returning id::int`;
        const result = await act.apply(tx, user, r.payload.payload, sig!.id);
        await audit(tx, { actor: { id: r.user_id, fullName: r.full_name }, action: `sign.${r.action}`, objectType: act.objectType,
          objectId: prep.objectId, new: { signatureId: sig!.id, meaning: act.meaning, content: prep.content }, reason: r.payload.reason });
        const o = { ok: true, signatureId: sig!.id, result };
        await tx`update sign_requests set done_at = now(), outcome = ${tx.json(o as never)} where id = ${id}`;
        return o;
      });
      return reply.redirect(`/#signed=${id}&sig=${outcome.signatureId}`);
    } catch (e) {
      const msg = (e as Error).message;
      await sql`update sign_requests set done_at = now(), outcome = ${sql.json({ ok: false, error: msg } as never)} where id = ${id}`;
      return done('Signature not applied', msg.replace(/[<>&]/g, ''));
    }
  }
}
