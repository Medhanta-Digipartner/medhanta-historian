// Catch up rollups and batches after a large import (runs the same job code until nothing is left).
import { connect } from '../server/db.js';
import { runRollups, runBatchesFromTags } from '../server/jobs.js';
const sql = connect(process.env.DATABASE_URL!);
let n = 0, k;
const t = Date.now();
while ((k = await runRollups(sql, 3000)) > 0) n += k;
console.log('rollup hours', n, (Date.now() - t) / 1000, 's; batches', await runBatchesFromTags(sql));
await sql.end();
