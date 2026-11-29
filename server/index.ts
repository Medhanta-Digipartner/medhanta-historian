import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { connect } from './db.js';
import { startJobs } from './jobs.js';
import { MASTER_TIMEOUTS, sqlMaster } from './master.js';
import { httpMlClient } from './ml.js';
import { oidcSignOn } from './signon.js';
import { mlJobs } from './mljobs.js';
import { demoSetup, ensureEdgeCollector } from './demo.js';

const config = loadConfig();
const sql = connect(config.DATABASE_URL, { role: config.DB_APP_ROLE });
const md = connect(config.MASTER_DATA_DATABASE_URL, MASTER_TIMEOUTS);
const ml = config.ML_URL ? httpMlClient(config.ML_URL) : undefined;
const signOn = oidcSignOn({ issuer: config.OIDC_ISSUER, clientId: config.OIDC_CLIENT_ID, clientSecret: config.OIDC_CLIENT_SECRET,
  redirectUri: config.OIDC_REDIRECT_URI });
const master = sqlMaster(md, process.env.MASTER_SCHEMA ?? 'report');
const app = await buildApp({ sql, signOn, master, ml, logger: true, cookieSecure: config.COOKIE_SECURE, displayTz: config.DISPLAY_TZ });
await app.listen({ port: config.PORT, host: config.HOST });
// The bundled collector (plant-edge service) authenticates with HISTORIAN_EDGE_KEY from the installation's secrets.
await ensureEdgeCollector(sql, process.env.HISTORIAN_EDGE_KEY);
const demo = process.env.HISTORIAN_DEMO === '1'
  ? [{ name: 'demo.setup', everyMs: 60_000, run: () => demoSetup(sql, master, ml, (m) => app.log.info(m)) }] : [];
const jobs = config.JOBS === 'on'
  ? startJobs(sql, (m, e) => app.log.error({ err: e }, m), [...(ml ? mlJobs(sql, ml, (m, e) => app.log.error({ err: e }, m)) : []), ...demo])
  : null;

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    jobs?.stop();
    await app.close();
    await sql.end();
    await md.end();
    process.exit(0);
  });
}
