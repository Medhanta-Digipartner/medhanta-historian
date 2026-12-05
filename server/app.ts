import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from './db.js';
import { SESSION_COOKIE, loadSession } from './auth.js';
import type { SignOn } from './signon.js';
import { ConnectionOff, Refusal, type Master } from './master.js';
import { authRoutes } from './routes/auth.js';
import { edgeRoutes } from './routes/edge.js';
import { setupRoutes } from './routes/setup.js';
import { dataRoutes } from './routes/data.js';
import { queryRoutes } from './routes/query.js';
import { analyticsRoutes } from './routes/analytics.js';
import { assetRoutes } from './routes/assets.js';
import { alarmRoutes } from './routes/alarms.js';
import { mlRoutes } from './routes/ml.js';
import { maintenanceRoutes } from './maintenance.js';
import type { MlClient } from './ml.js';
import type { Links } from './links.js';
import { contextRoutes } from './context.js';
import { cpvRoutes } from './cpv.js';
import { noteRoutes } from './notes.js';
import { softRoutes } from './soft.js';

export const VERSION = '0.1.0';

export interface AppOptions {
  sql: Sql;
  signOn: SignOn;
  master: Master;
  ml?: MlClient;
  logger?: boolean | { level: string };
  webRoot?: string;
  cookieSecure?: boolean;
  displayTz?: string;
  /** Platform identity (report.employee_v1, report.permission_grant_v1): people for maintenance "who". Optional. */
  identity?: Sql;
  /** Platform links to other products' report views (TrueBatch, Operations, LIMS). Optional. */
  links?: Links;
  /** A simulated plant (MEDHANTA_SIMULATED=1): health says so and every screen shows the simulated-data bar. */
  simulated?: boolean;
}

export async function buildApp(o: AppOptions): Promise<FastifyInstance> {
  const { sql, signOn, master } = o;
  const app = Fastify({ logger: o.logger ?? false, trustProxy: true, bodyLimit: 2 * 1024 * 1024 });
  app.decorate('cookieSecure', o.cookieSecure ?? true);
  app.decorate('master', master);
  app.decorate('simulated', o.simulated ?? false);
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ConnectionOff) return reply.code(503).send({ error: 'connection_off', problems: [err.message] });
    if (err instanceof Refusal) return reply.code(400).send({ error: 'refused', problems: [err.message] });
    if ((err as { code?: string }).code === '23505') return reply.code(409).send({ error: 'exists', problems: ['This already exists.'] });
    if ((err as { statusCode?: number }).statusCode && (err as { statusCode: number }).statusCode < 500) return reply.send(err);
    app.log.error(err);
    return reply.code(500).send({ error: 'server_error' });
  });
  await app.register(fastifyCookie);

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    // Writes must be JSON: with SameSite=Strict cookies this blocks cross-site form posts.
    if (req.method !== 'GET' && req.method !== 'HEAD' && !req.headers['content-type']?.startsWith('application/json')) {
      return reply.code(415).send({ error: 'json_required' });
    }
    const sid = req.cookies[SESSION_COOKIE];
    if (sid && req.url !== '/api/logout') req.user = (await loadSession(sql, signOn, sid)) ?? undefined;
  });
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'same-origin');
    reply.header('x-frame-options', 'DENY');
    return payload;
  });

  // Needs no session: the screens read `simulated` and the server's time from it before anything else.
  app.get('/api/health', async (_req, reply) => {
    try {
      await sql`select 1`;
      return { status: 'ok', version: VERSION, serverTime: new Date().toISOString(), ...(o.simulated ? { simulated: true } : {}) };
    } catch {
      return reply.code(503).send({ status: 'error', version: VERSION });
    }
  });

  authRoutes(app, sql, signOn);
  edgeRoutes(app, sql);
  setupRoutes(app, sql, master);
  dataRoutes(app, sql, master, o.displayTz ?? 'Asia/Kolkata');
  queryRoutes(app, sql, o.displayTz ?? 'Asia/Kolkata');
  analyticsRoutes(app, sql);
  assetRoutes(app, sql, master);
  alarmRoutes(app, sql, master);
  mlRoutes(app, sql, master, o.ml, o.links ?? {});
  maintenanceRoutes(app, sql, master, { identity: o.identity, links: o.links ?? {} });
  contextRoutes(app, sql, master, o.links ?? {});
  cpvRoutes(app, sql, master, o.displayTz ?? 'Asia/Kolkata');
  noteRoutes(app, sql, master);
  softRoutes(app, sql, master, o.ml, o.links ?? {});

  const root = o.webRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web');
  if (existsSync(path.join(root, 'index.html'))) {
    await app.register(fastifyStatic, { root });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith('/api/') || req.url.startsWith('/edge/') ? reply.code(404).send({ error: 'not found' }) : reply.sendFile('index.html'));
  }
  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    cookieSecure: boolean;
    master: Master;
    simulated: boolean;
  }
}
