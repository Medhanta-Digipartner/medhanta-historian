// DEVELOPMENT ONLY: the app with a stand-in for core's sign-on (no passwords; pick a demo person).
// Never part of the production image (index.ts does not import it). Binds 127.0.0.1.
import { randomUUID } from 'node:crypto';
import { buildApp } from '../server/app.js';
import { connect } from '../server/db.js';
import { startJobs } from '../server/jobs.js';
import { MASTER_TIMEOUTS, sqlMaster } from '../server/master.js';
import { httpMlClient } from '../server/ml.js';
import { mlJobs } from '../server/mljobs.js';
import { demoSetup, ensureEdgeCollector } from '../server/demo.js';
import { PERMISSIONS } from '../server/auth.js';
import { runCpv } from '../server/cpv.js';
import { runDeviationNotes, setPublicUrl } from '../server/notes.js';
import type { Identity, SignOn } from '../server/signon.js';

const ALL = Object.keys(PERMISSIONS);
const people: Record<string, { sub: string; name: string; permissions: string[] }> = {
  'eng.demo': { sub: '22222222-0000-4000-8000-000000000001', name: 'Demo Engineer', permissions: ALL.filter((p) => !p.includes('approve') && !p.includes('limit.sign')) },
  'qa.demo': { sub: '22222222-0000-4000-8000-000000000002', name: 'Demo QA', permissions: ['historian.data.read', 'historian.alarm.ack', 'historian.limit.sign', 'historian.model.approve', 'historian.audit.read', 'historian.cpv.read', 'historian.cpv.approve'] },
  'op.demo': { sub: '22222222-0000-4000-8000-000000000003', name: 'Demo Operator', permissions: ['historian.data.read', 'historian.alarm.ack'] },
  'admin.dev': { sub: '22222222-0000-4000-8000-000000000004', name: 'Dev Admin', permissions: ALL },
};
const who = (login: string): Identity => {
  const p = people[login];
  if (!p) throw new Error('unknown');
  return { ...p, login, refreshToken: login, idToken: `id-${login}` };
};
const devSignOn: SignOn = {
  authUrl: ({ state, loginHint }) => loginHint ? `/cb?${new URLSearchParams({ state, code: loginHint })}`
    : `/dev-login?${new URLSearchParams({ state })}`,
  exchange: async (code) => who(code),
  refresh: async (t) => who(t),
  logoutUrl: () => '/',
  verifyLogoutToken: async () => { throw new Error('dev stand-in: no back-channel logout'); },
};
const env = process.env;
const sql = connect(env.DATABASE_URL!);
const md = connect(env.MASTER_DATA_DATABASE_URL!, MASTER_TIMEOUTS);
const ml = env.ML_URL ? httpMlClient(env.ML_URL) : undefined;
const app = await buildApp({ sql, signOn: devSignOn, master: sqlMaster(md), ml, logger: { level: 'warn' }, cookieSecure: false, webRoot: env.WEB_ROOT });
app.get('/dev-login', async (req, reply) => {
  const state = (req.query as { state?: string }).state ?? '';
  const links = Object.entries(people).map(([l, p]) => `<li><a href="/cb?${new URLSearchParams({ state, code: l })}">${p.name}</a></li>`).join('');
  return reply.type('text/html').send(`<!doctype html><meta charset=utf-8><title>Dev sign-in</title><body style="font-family:system-ui;max-width:30rem;margin:4rem auto">
    <h2>Development sign-in (stand-in for Medhanta core)</h2><ul>${links}</ul></body>`);
});
void randomUUID;
await app.listen({ port: Number(env.PORT ?? 8131), host: '127.0.0.1' });
console.log(`dev app on http://127.0.0.1:${env.PORT ?? 8131}`);
await ensureEdgeCollector(sql, env.HISTORIAN_EDGE_KEY);
await setPublicUrl(sql, `http://127.0.0.1:${env.PORT ?? 8131}`);
const demo = env.HISTORIAN_DEMO === '1' ? [{ name: 'demo.setup', everyMs: 30_000, run: () => demoSetup(sql, sqlMaster(md), ml, (m) => console.log(m)) }] : [];
const phase23 = [{ name: 'cpv', everyMs: 60_000, run: () => runCpv(sql, {}, Date.now(), 500) },
  { name: 'deviation-notes', everyMs: 30_000, run: () => runDeviationNotes(sql, sqlMaster(md)) }];
if (env.JOBS !== 'off') startJobs(sql, (m, e) => console.error(m, e), [...phase23, ...(ml ? mlJobs(sql, ml, (m, e) => console.error(m, e)) : []), ...demo]);
