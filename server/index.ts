import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { connect } from './db.js';
import { startJobs } from './jobs.js';
import { MASTER_TIMEOUTS, setProductCodes, sqlMaster } from './master.js';
import { httpMlClient } from './ml.js';
import { oidcSignOn } from './signon.js';
import { mlJobs } from './mljobs.js';
import { demoSetup, edgeKey, ensureEdgeCollector } from './demo.js';
import type { Links } from './links.js';
import { runBatchesFromTrueBatch } from './context.js';
import { runCpv } from './cpv.js';
import { runDeviationNotes, setPublicUrl } from './notes.js';

const config = loadConfig();
const sql = connect(config.DATABASE_URL, { role: config.DB_APP_ROLE });
const md = connect(config.MASTER_DATA_DATABASE_URL, MASTER_TIMEOUTS);
const identity = config.IDENTITY_DATABASE_URL ? connect(config.IDENTITY_DATABASE_URL, MASTER_TIMEOUTS) : undefined;
// Platform links: each provider's report views with this product's own read-only login (optional).
const links: Links = Object.fromEntries(([['truebatch', config.TRUEBATCH_DATABASE_URL],
  ['truebatch_capsules', config.TRUEBATCH_CAPSULES_DATABASE_URL], ['truebatch_injectables', config.TRUEBATCH_INJECTABLES_DATABASE_URL], ['ops', config.OPS_DATABASE_URL], ['lims', config.LIMS_DATABASE_URL], ['logbook', config.LOGBOOK_DATABASE_URL]] as const)
  .filter(([, url]) => !!url).map(([k, url]) => [k, { sql: connect(url!, MASTER_TIMEOUTS), schema: 'report' }]));
const ml = config.ML_URL ? httpMlClient(config.ML_URL) : undefined;
const signOn = oidcSignOn({ issuer: config.OIDC_ISSUER, clientId: config.OIDC_CLIENT_ID, clientSecret: config.OIDC_CLIENT_SECRET,
  redirectUri: config.OIDC_REDIRECT_URI });
const master = sqlMaster(md, process.env.MASTER_SCHEMA ?? 'report');
const app = await buildApp({ sql, signOn, master, ml, logger: true, cookieSecure: config.COOKIE_SECURE, displayTz: config.DISPLAY_TZ, identity, links,
  // A simulated plant (simulation clock, invented data): the platform sets MEDHANTA_SIMULATED=1; every screen then says so.
  simulated: process.env.MEDHANTA_SIMULATED === '1' });
await setPublicUrl(sql, config.PUBLIC_URL ?? new URL(config.OIDC_REDIRECT_URI).origin);
await setProductCodes(sql);
await app.listen({ port: config.PORT, host: config.HOST });
// The bundled collector (plant-edge service) authenticates with HISTORIAN_EDGE_KEY from the installation's secrets.
await ensureEdgeCollector(sql, await edgeKey(sql));
const demo = process.env.HISTORIAN_DEMO === '1'
  ? [{ name: 'demo.setup', everyMs: 60_000, run: () => demoSetup(sql, master, ml, (m) => app.log.info(m), links) }] : [];
const jobs = config.JOBS === 'on'
  ? startJobs(sql, (m, e) => app.log.error({ err: e }, m), [
    { name: 'links.batches', everyMs: 60_000, run: () => runBatchesFromTrueBatch(sql, master, links) },
    { name: 'cpv', everyMs: 10 * 60_000, run: () => runCpv(sql, links, Date.now(), 500) },
    { name: 'deviation-notes', everyMs: 60_000, run: () => runDeviationNotes(sql, master) },
    ...(ml ? mlJobs(sql, ml, (m, e) => app.log.error({ err: e }, m)) : []), ...demo])
  : null;

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    jobs?.stop();
    await app.close();
    await sql.end();
    await md.end();
    await identity?.end();
    for (const l of Object.values(links)) await l.sql.end();
    process.exit(0);
  });
}
