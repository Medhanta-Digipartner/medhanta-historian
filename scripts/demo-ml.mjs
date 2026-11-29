// Dev: trains and approves the ML models of the simulated plant through the API (engineer trains, QA signs).
import { signIn } from './devclient.mjs';
const log = (...a) => console.error(...a);
const eng = await signIn('admin.dev');
const qa = await signIn('qa.demo');
const machines = Object.fromEntries((await eng.api('GET', '/api/machines')).map((m) => [m.code, m.id]));
const tags = Object.fromEntries((await eng.api('GET', '/api/tags')).map((t) => [t.name, t]));
const DAY = 86400_000;
const now = Date.now();
const approve = async (id, what) => { await qa.sign('model.approve', { modelId: id }, `Validated on simulated data (ml/VALIDATION.md): ${what}`); log('approved', what); };

for (const [code, id] of Object.entries(machines)) {
  const r = await eng.api('POST', '/api/ml/importance', { machineId: id, days: 30 });
  log(code, 'important tags:', r.tags.slice(0, 5).map((t) => `${t.tag} ${t.score}`).join(', '));
  // normal period: first 14 days of history (the engineer picks a clean period on the trend)
  const from = new Date(now - 44 * DAY), to = new Date(now - 30 * DAY);
  const m = await eng.api('POST', '/api/ml/mspc/train', { machineId: id, from, to });
  log(code, 'mspc model', m.id, 'groups', Object.keys(m.body.models));
  await approve(m.id, `${code} anomaly model`);
}
const watches = [
  { tag: 'PUMP-07.VibRMS', threshold: 4.5 },
  { tag: 'PRESS-01.EjectionForce', thresholdRel: 0.6, covariates: ['PRESS-01.MainForce'] },
  { tag: 'AHU-03.FilterDP', threshold: 350 },
];
for (const w of watches) {
  const m = await eng.api('POST', '/api/ml/pdm/watch', { tagId: tags[w.tag].id, threshold: w.threshold ?? null, thresholdRel: w.thresholdRel ?? null,
    covariates: (w.covariates ?? []).map((n) => tags[n].id) });
  await approve(m.id, `wear watch ${w.tag}`);
  const r = await eng.api('GET', `/api/ml/pdm/${m.id}`);
  log(w.tag, 'status', r.status, 'rul', r.rul_days, r.note ?? '');
}
const batches = await eng.api('GET', `/api/batches?machineId=${machines['PRESS-01']}&limit=500`);
for (const product of ['PARA500', 'MET850']) {
  // best batches: the first finished ones of the product in the clean period (an engineer would use quality results)
  const best = batches.filter((b) => b.product === product && b.end && new Date(b.start).getTime() < now - 30 * DAY).slice(-12).map((b) => b.id);
  const m = await eng.api('POST', '/api/ml/golden/train', { machineId: machines['PRESS-01'], best });
  await approve(m.id, `golden batch ${product}`);
  const last = batches.find((b) => b.product === product && b.end);
  const s = await eng.api('GET', `/api/ml/golden/${m.id}/batch/${last.id}`);
  log(product, 'golden model', m.id, 'latest batch', last.batchNo, 'deviates', s.score?.deviates, 'distance', s.score?.distance);
}
log('done');
