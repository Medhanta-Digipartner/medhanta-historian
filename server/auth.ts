import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Sql } from './db.js';
import type { SignOn } from './signon.js';

// Rights are this product's permission codes from core's token (PL-01), checked on the server per action.
// Same codes and labels as apps/historian/manifest.json on the platform.
export const PERMISSIONS = {
  'historian.data.read': 'See trends, alarms, batches, reports and ML findings',
  'historian.alarm.ack': 'Acknowledge alarms (action alarms need an e-signature)',
  'historian.connection.edit': 'Set up collectors, connections and browse machines',
  'historian.tag.edit': 'Add and change tags, groups, calculated tags and retention',
  'historian.limit.sign': 'Approve tag limits (e-signature)',
  'historian.model.train': 'Train ML models',
  'historian.model.approve': 'Approve ML models for use (e-signature)',
  'historian.maintenance.plan': 'Plan, close and dismiss predictive maintenance recommendations',
  'historian.audit.read': 'Read the audit trail',
  'historian.cpv.read': 'See continued process verification (CPV) of in-process parameters',
  'historian.cpv.approve': 'Approve CPV reports (e-signature)',
} as const;
export type Permission = keyof typeof PERMISSIONS;
const CODES = Object.keys(PERMISSIONS) as Permission[];
export const BASE: Permission = 'historian.data.read';

export const asPermissions = (codes: readonly string[]): Permission[] => CODES.filter((c) => codes.includes(c));
// Any historian right includes the base read right (a person who acknowledges alarms must see them).
export const withBaseRight = (codes: readonly Permission[]): Permission[] =>
  codes.length && !codes.includes(BASE) ? CODES.filter((c) => c === BASE || codes.includes(c)) : [...codes];

export const POLICY = { sessionIdleMinutes: 30, permissionCheckMinutes: 5 };
export const SESSION_COOKIE = 'hsid';

export interface SessionUser {
  id: number;
  username: string;
  fullName: string;
  employeeId: string;
  permissions: Permission[];
  sessionId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: SessionUser;
  }
}

export const newSessionId = () => randomBytes(32).toString('base64url');
export const sessionKey = (sessionId: string) => createHash('sha256').update(sessionId).digest('base64url');

/** Loads the session; renews the codes from core every few minutes so a revoked right ends quickly (PL-01). */
export async function loadSession(sql: Sql, signOn: SignOn, sessionId: string): Promise<SessionUser | null> {
  const key = sessionKey(sessionId);
  const end = async () => {
    await sql`update sessions set permissions = '{}', refresh_token = null, last_seen_at = '-infinity' where id = ${key}`;
    return null;
  };
  const [due] = await sql<{ refresh_token: string | null }[]>`
    update sessions set checked_at = now()
    where id = ${key} and checked_at < now() - make_interval(mins => ${POLICY.permissionCheckMinutes})
      and last_seen_at > now() - make_interval(mins => ${POLICY.sessionIdleMinutes})
    returning refresh_token`;
  if (due) {
    try {
      const id = await signOn.refresh(due.refresh_token ?? '');
      await sql`update sessions set permissions = ${withBaseRight(asPermissions(id.permissions))},
                  refresh_token = coalesce(${id.refreshToken ?? null}, refresh_token), id_token = coalesce(${id.idToken ?? null}, id_token)
                where id = ${key}`;
    } catch {
      return end();
    }
  }
  const [row] = await sql<{ id: number; username: string; full_name: string; employee_id: string; permissions: string[] }[]>`
    update sessions s set last_seen_at = now() from users u
    where s.id = ${key} and u.id = s.user_id and s.last_seen_at > now() - make_interval(mins => ${POLICY.sessionIdleMinutes})
    returning u.id::int as id, u.username, u.full_name, u.employee_id::text, s.permissions`;
  const permissions = asPermissions(row?.permissions ?? []);
  if (!row || !permissions.includes(BASE)) return end();
  return { id: row.id, username: row.username, fullName: row.full_name, employeeId: row.employee_id, permissions, sessionId };
}

export function requirePermission(...codes: Permission[]) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const user = req.user;
    if (!user) return reply.code(401).send({ error: 'not_logged_in' });
    if (codes.length && !codes.some((c) => user.permissions.includes(c))) return reply.code(403).send({ error: 'forbidden' });
  };
}

export const parseId = (raw: string): number | null => (/^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : null);
