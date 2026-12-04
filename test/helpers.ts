import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { connect, type Sql } from '../server/db.js';
import { migrate } from '../db/migrate.js';
import { buildApp } from '../server/app.js';
import { ConnectionOff, type Equipment, type Master } from '../server/master.js';
import type { Identity, SignOn } from '../server/signon.js';
import type { MlClient } from '../server/ml.js';
import type { Links } from '../server/links.js';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://historian_owner:dev@localhost:5432/historian_test';

export interface TestApp { app: FastifyInstance; owner: Sql; sql: Sql; master: FakeMaster; close: () => Promise<void> }
export interface FakeMaster extends Master { all: Map<string, Equipment>; cut: boolean }

export function fakeMaster(): FakeMaster {
  const m: FakeMaster = {
    all: new Map(), cut: false,
    equipment: async (ids) => {
      if (m.cut) throw new ConnectionOff();
      return [...m.all.values()].filter((e) => !ids || ids.includes(e.itemId)).map((e) => ({ ...e }));
    },
  };
  return m;
}
export function addEquipment(m: FakeMaster, code: string, type = 'Pump', active = true) {
  const itemId = randomUUID();
  m.all.set(itemId, { itemId, code, name: `${code} name`, type, version: 1, active });
  return itemId;
}

export const people = new Map<string, { sub: string; name: string; permissions: string[] }>();
export function person(login: string, permissions: string[]) {
  people.set(login, { sub: randomUUID(), name: login.toUpperCase(), permissions });
}
export function fakeSignOn(): SignOn {
  const who = (login: string): Identity => {
    const p = people.get(login);
    if (!p) throw new Error('refused');
    return { ...p, login, permissions: [...p.permissions], refreshToken: login, idToken: `id-${login}` };
  };
  return {
    authUrl: ({ state, loginHint }) => `/cb?${new URLSearchParams({ state, code: loginHint ?? '' })}`,
    exchange: async (code) => who(code), refresh: async (t) => who(t), logoutUrl: () => '/',
    // the stand-in accepts a token 'logout:<login>' (the real check is tested on checkLogoutClaims)
    verifyLogoutToken: async (tok) => { const p = people.get(tok.replace(/^logout:/, '')); if (!tok.startsWith('logout:') || !p) throw new Error('bad'); return { sub: p.sub }; },
  };
}

/** A fresh schema per test file (files run in parallel). */
export async function freshApp(ml?: MlClient, links?: Links): Promise<TestApp> {
  const schema = `t_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const owner = connect(TEST_DATABASE_URL, { searchPath: schema });
  await owner.unsafe(`create schema ${schema}`);
  await owner.unsafe(`grant usage on schema ${schema} to historian_app`);
  await migrate(owner);
  const sql = connect(TEST_DATABASE_URL, { role: 'historian_app', searchPath: schema });
  const master = fakeMaster();
  const app = await buildApp({ sql, signOn: fakeSignOn(), master, ml, webRoot: '/nonexistent', cookieSecure: false, links });
  return { app, owner, sql, master, close: async () => { await app.close(); await sql.end(); await owner.unsafe(`drop schema ${schema} cascade`); await owner.end(); } };
}

export async function login(app: FastifyInstance, username: string) {
  const start = await app.inject({ method: 'GET', url: `/login?login_hint=${username}` });
  const pend = start.cookies.find((c) => c.name === 'hsignon');
  const res = await app.inject({ method: 'GET', url: String(start.headers.location), headers: { cookie: `hsignon=${pend?.value ?? ''}` } });
  const c = res.cookies.find((x) => x.name === 'hsid');
  return { res, cookie: c ? `hsid=${c.value}` : '' };
}
export function call(app: FastifyInstance, cookie: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, headers: Record<string, string> = {}) {
  return app.inject({ method, url, headers: { cookie, ...headers }, ...(method === 'GET' ? {} : { payload: payload ?? {} }) });
}
/** E-signature as a person does it: /api/sign, /sign/<id> to core (stand-in) with prompt=login, back to /cb as `as`. */
export async function sign(app: FastifyInstance, cookie: string, action: string, payload: unknown, as: string, reason = 'Test signature') {
  const s = await call(app, cookie, 'POST', '/api/sign', { action, payload, reason });
  if (s.statusCode !== 200) return { status: s.statusCode, body: s.json() };
  const { url } = s.json() as { url: string };
  const a = await app.inject({ method: 'GET', url });
  const pend = a.cookies.find((c) => c.name === 'hsignon');
  const state = new URL(String(a.headers.location), 'http://x').searchParams.get('state')!;
  const b = await app.inject({ method: 'GET', url: `/cb?${new URLSearchParams({ state, code: as })}`, headers: { cookie: `hsignon=${pend?.value ?? ''}` } });
  return { status: b.statusCode, location: String(b.headers.location ?? ''), body: b.body };
}
