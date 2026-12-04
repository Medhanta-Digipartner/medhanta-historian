import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addEquipment, call, freshApp, login, person, sign, TEST_DATABASE_URL, type TestApp } from './helpers.js';
import { connect, type Sql } from '../server/db.js';
import { ingest } from '../server/routes/edge.js';
import { runRollups } from '../server/jobs.js';
import { demoLab } from '../server/demo.js';
import { demoLabResults, fnv1a, gauss } from '../server/demolab.js';
import { labSet, runSoft } from '../server/soft.js';
import type { Links } from '../server/links.js';

// Historian upgrade phase 4: C6 soft sensors. Paired history from the DEMO simulated lab, LIMS result_v1 and TrueBatch
// reading_v1 (stand-in tables read through a Links source); the worker is a stand-in that predicts 6 x the mean main
// force (the real PLS is tested in ml/tests/test_soft.py).

let t: TestApp;
let prov: Sql;
let links: Links;
const schema = `prov4_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
let eng: string, qa: string, viewer: string;
let machineId: number, force: number;
const MIN = 60_000, HOUR = 3600_000;
const T = Math.floor(Date.now() / MIN) * MIN;
// SB01..SB17: finished batches of 40 min, one an hour, the last ending 3 h 20 min ago (its DEMO lab result is not out
// yet: 4 h lab delay); SB18 running for the last 30 min at a much higher force (predicted out of spec)
const BATCHES = Array.from({ length: 17 }, (_, i) => ({ no: `SB${String(i + 1).padStart(2, '0')}`, start: T - (20 - i) * HOUR, end: T - (20 - i) * HOUR + 40 * MIN, f: 15 + (i % 4) * 0.3 }));
const RUNNING = { no: 'SB18', start: T - 30 * MIN, f: 19 };
let mlPass = true;
let mlInSpec = false;

const fakeMl = {
  call: async <R,>(path: string, body: Record<string, unknown>): Promise<R> => {
    if (path === '/soft/fit') {
      const bs = body.batches as unknown[];
      return { kind: 'soft_sensor', names: body.names, n: bs.length, components: 1, halfwidth: 3, coef: [6], x_std: [0.4], vip: [1], spec: body.spec,
        validation: { passed: mlPass, n_test: 4, n_train: bs.length - 4, rmse: 1.5, r2: mlPass ? 0.8 : 0.2, coverage: mlPass ? 0.9 : 0.5, rule: 'held-out R² >= 0.5', test: [] } } as R;
    }
    if (path === '/soft/score') {
      const v = ((body.tags as Record<string, (number | null)[]>).MainForce ?? []).filter((x): x is number => x != null);
      const pred = mlInSpec ? 95 : (6 * v.reduce((a, b) => a + b, 0)) / v.length;
      const spec = (body.model as { spec: { lo: number | null; hi: number | null } }).spec;
      const ok = (x: number) => (spec.lo == null || x >= spec.lo) && (spec.hi == null || x <= spec.hi);
      return { pred, lo: pred - 3, hi: pred + 3, status: !ok(pred) ? 'out' : ok(pred - 3) && ok(pred + 3) ? 'in' : 'near', inside: true, minutes: v.length,
        t2: 1, spe: 1, t2_limit: 9, spe_limit: 9, contributions: [{ tag: 'MainForce', effect: 1 }] } as R;
    }
    return {} as R;
  },
};

beforeAll(async () => {
  process.env.HISTORIAN_DEMO_MACHINES = 'EQ-CMP-02:press';
  prov = connect(TEST_DATABASE_URL);
  await prov.unsafe(`create schema ${schema}`);
  await prov.unsafe(`
    create table ${schema}.result_v1 (lot_number text, test_key text, test_name text, ipc_field text, value numeric, unit text, limit_text text);
    create table ${schema}.reading_v1 (batch_number text, parameter text, field text, value numeric, unit text, low_limit numeric, high_limit numeric, limit_of text);`);
  const src = { sql: prov, schema };
  links = { truebatch: src, lims: src };
  t = await freshApp(fakeMl, links);
  person('eng.p4', ['historian.data.read', 'historian.connection.edit', 'historian.tag.edit', 'historian.model.train', 'historian.alarm.ack']);
  person('qa.p4', ['historian.data.read', 'historian.model.approve']);
  person('view.p4', ['historian.data.read']);
  eng = (await login(t.app, 'eng.p4')).cookie;
  qa = (await login(t.app, 'qa.p4')).cookie;
  viewer = (await login(t.app, 'view.p4')).cookie;
  const itemId = addEquipment(t.master, 'EQ-CMP-02', 'Tablet press');
  machineId = (await call(t.app, eng, 'POST', '/api/machines', { itemId })).json().id;
  await call(t.app, eng, 'POST', '/api/collectors', { name: 'edge-p4' });
  const conn = (await call(t.app, eng, 'POST', '/api/connections', { collectorId: 1, name: 'OPC', kind: 'opcua', endpoint: 'opc.tcp://127.0.0.1:4840/x', machineId })).json().id;
  const imp = (await call(t.app, eng, 'POST', '/api/tags/import', { connectionId: conn, items: [{ ref: 'ns=1;s=F', name: 'MainForce', unit: 'kN' }] })).json();
  force = imp.tags[0].id;
  const rows: [number, number, number, null, 0, null][] = [];
  for (const b of [...BATCHES, { ...RUNNING, end: T }]) {
    for (let ms = b.start; ms < b.end; ms += MIN) rows.push([force, ms, b.f + ((ms / MIN) % 3 - 1) * 0.05, null, 0, null]);
    await t.owner`insert into batches (machine_id, batch_no, product, start_ts, end_ts, source)
      values (${machineId}, ${b.no}, 'FG-PCM500', ${new Date(b.start)}, ${b === BATCHES.find((x) => x.no === b.no) ? new Date(b.end) : null}, 'tag')`;
  }
  await t.owner`select ensure_partitions_range(${new Date(T - 21 * HOUR).toISOString().slice(0, 10)}::date, current_date + 1)`;
  for (let i = 0; i < rows.length; i += 2000) await ingest(t.sql, null, rows.slice(i, i + 2000));
  while ((await runRollups(t.sql)) > 0) { /* all hours */ }
  // LIMS: an assay of 10 batches only (too few to learn from); TrueBatch: hardness readings of every finished batch
  for (const b of BATCHES.slice(0, 10)) await prov.unsafe(`insert into ${schema}.result_v1 values ($1, 'test-3', 'Assay (% of label claim)', null, $2, '%', '95.0 to 105.0 %')`, [b.no, 99 + b.f - 15]);
  for (const b of BATCHES) for (let k = 0; k < 5; k++) {
    await prov.unsafe(`insert into ${schema}.reading_v1 values ($1, 'Hardness of 5 tablets', 'hardness', $2, 'N', 80, 110, 'mean')`, [b.no, 6 * b.f + k - 2]);
  }
});
afterAll(async () => {
  delete process.env.HISTORIAN_DEMO_MACHINES;
  await t?.close();
  await prov?.unsafe(`drop schema if exists ${schema} cascade`);
  await prov?.end();
});

describe('C6 DEMO simulated lab', () => {
  it('gives the same numbers as sim/lab.py (shared vectors)', () => {
    expect(fnv1a('B261201-0800|granule')).toBe(1280732014);
    expect(gauss('B261201-0800', 'granule')).toBeCloseTo(-1.7578549020513599, 12);
    expect(demoLabResults('B261201-0800', 0, 15.3)).toEqual({ hardness: 89.5, dissolution: 94.0 });
    expect(demoLabResults('X1', 1, 23.0)).toEqual({ hardness: 127.9, dissolution: 97.0 });
  });

  it('makes results for finished press batches 4 h after their end, once, marked DEMO and insert-only', async () => {
    expect(await demoLab(t.sql, () => {})).toBe(16);                     // SB17 ended 3 h 20 min ago: not yet
    expect(await demoLab(t.sql, () => {})).toBe(0);
    const r = await t.sql<{ test_key: string; test_name: string; limit_text: string; n: number }[]>`
      select test_key, test_name, limit_text, count(*)::int as n from demo_lab_results group by 1, 2, 3 order by 1`;
    expect(r).toEqual([{ test_key: 'dissolution', test_name: 'Dissolution, 30 min (mean of 6) (DEMO simulated lab)', limit_text: 'NLT 85 %', n: 16 },
      { test_key: 'hardness', test_name: 'Hardness (mean of 5 tablets) (DEMO simulated lab)', limit_text: '85 to 105 N', n: 16 }]);
    const [audit] = await t.sql`select 1 from audit_log where action = 'demo.lab'`;
    expect(audit).toBeTruthy();
    await expect(t.owner`update demo_lab_results set value = 1`).rejects.toThrow();
    const lab = await labSet(t.sql, links, 'demo', 'hardness', ['SB01']);
    expect(lab!.values.get('SB01')).toBe(demoLabResults('SB01', 0, (await t.sql<{ f: number }[]>`select sum(avg * n) / sum(n) as f from rollup_1m
      where tag_id = ${force} and bucket >= ${new Date(BATCHES[0]!.start)} and bucket < ${new Date(BATCHES[0]!.end)} and avg > 1`)[0]!.f).hardness);
    expect(lab!.spec).toMatchObject({ lo: 85, hi: 105, text: '85 to 105 N' });
  });
});

describe('C6 soft sensors', () => {
  let demoModel: number, failModel: number;

  it('lists the lab tests that pair with the batches, per source', async () => {
    const r = (await call(t.app, eng, 'GET', `/api/ml/soft/tests?machineId=${machineId}&product=FG-PCM500`)).json();
    expect(r.batches).toBe(17);
    const by = (s: string, k: string) => r.tests.find((x: { source: string; key: string }) => x.source === s && x.key === k);
    expect(by('demo', 'hardness')).toMatchObject({ pairs: 16, limitText: '85 to 105 N' });
    expect(by('truebatch', 'hardness')).toMatchObject({ pairs: 17, unit: 'N' });
    expect(by('lims', 'Assay (% of label claim)')).toMatchObject({ pairs: 10, limitText: '95.0 to 105.0 %' });
    expect(r.names).toEqual(['MainForce']);
  });

  it('trains from paired history (needs 15 batches), with the spec from the lab data, audited', async () => {
    const few = await call(t.app, eng, 'POST', '/api/ml/soft/train', { machineId, product: 'FG-PCM500', source: 'lims', key: 'Assay (% of label claim)' });
    expect(few.statusCode).toBe(400);
    expect(few.body).toMatch(/at least 15/);
    expect((await call(t.app, viewer, 'POST', '/api/ml/soft/train', { machineId, product: 'FG-PCM500', source: 'demo', key: 'hardness' })).statusCode).toBe(403);
    const d = await call(t.app, eng, 'POST', '/api/ml/soft/train', { machineId, product: 'FG-PCM500', source: 'demo', key: 'hardness' });
    expect(d.statusCode).toBe(200);
    expect(d.json().params).toMatchObject({ source: 'demo', demo: true, pairs: 16, unit: 'N', spec: { lo: 85, hi: 105 } });
    demoModel = d.json().id;
    const tb = (await call(t.app, eng, 'POST', '/api/ml/soft/train', { machineId, product: 'FG-PCM500', source: 'truebatch', key: 'hardness' })).json();
    expect(tb.params).toMatchObject({ source: 'truebatch', pairs: 17, testName: 'Hardness of 5 tablets', spec: { lo: 80, hi: 110, ref: 'batch record limits (mean)' } });
    mlPass = false;
    failModel = (await call(t.app, eng, 'POST', '/api/ml/soft/train', { machineId, product: 'FG-PCM500', source: 'demo', key: 'dissolution' })).json().id;
    mlPass = true;
    const [a] = await t.sql`select new_value from audit_log where action = 'model.train' and object_id = ${String(demoModel)}`;
    expect(a!.new_value).toMatchObject({ kind: 'soft', source: 'demo', key: 'hardness', pairs: 16 });
    const ms = (await call(t.app, viewer, 'GET', `/api/models?machineId=${machineId}`)).json();
    expect(ms.find((m: { id: number }) => m.id === demoModel).soft).toMatchObject({ names: ['MainForce'], validation: { passed: true } });
  });

  it('QA approves only a soft sensor that passed its held-out validation; the signature says advisory', async () => {
    const bad = await sign(t.app, qa, 'model.approve', { modelId: failModel }, 'qa.p4');
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toMatch(/did not pass its held-out validation/);
    const s = await call(t.app, qa, 'POST', '/api/sign', { action: 'model.approve', payload: { modelId: demoModel }, reason: 'validated' });
    expect(s.json().summary).toMatch(/ADVISORY ONLY: predicted, not a release result/);
    expect(s.json().summary).toMatch(/DEMO simulated lab/);
    expect((await sign(t.app, qa, 'model.approve', { modelId: demoModel }, 'qa.p4')).status).toBe(302);
  });

  it('predicts the running batch (and the record of recent ones); out of spec raises a finding marked as a prediction', async () => {
    expect(await runSoft(t.sql, fakeMl)).toBe(18);
    const ps = await t.sql<{ batch_no: string; final: boolean; status: string }[]>`select b.batch_no, p.final, p.status from soft_predictions p join batches b on b.id = p.batch_id
      where p.model_id = ${demoModel} order by b.start_ts`;
    expect(ps.length).toBe(18);
    expect(ps.slice(0, 17).every((p) => p.final && p.status === 'in')).toBe(true);
    expect(ps[17]).toMatchObject({ batch_no: 'SB18', final: false, status: 'out' });
    const fs = await t.sql<{ kind: string; severity: string; title: string; detail: { batchNo: string; advisory: string } }[]>`select kind, severity, title, detail from findings where kind = 'soft'`;
    expect(fs.length).toBe(1);
    expect(fs[0]).toMatchObject({ severity: 'alarm', detail: { batchNo: 'SB18' } });
    expect(fs[0]!.title).toMatch(/^Predicted hardness .* for batch SB18: outside spec 85 to 105 N \(predicted, not a release result\)$/);
    // a final prediction is kept as made; the next run predicts only the running batch again
    await expect(t.owner`update soft_predictions set pred = 0 where final`).rejects.toThrow(/never changes/);
    expect(await runSoft(t.sql, fakeMl)).toBe(1);
    // never published: soft findings stay out of report.finding_v1
    const [pub] = await t.owner<{ n: number }[]>`select count(*)::int as n from report.finding_v1 where kind = 'soft'`;
    expect(pub!.n).toBe(0);
  });

  it('shows prediction, interval, spec and the lab result on the machine and batch pages', async () => {
    const r = (await call(t.app, viewer, 'GET', `/api/soft?machineId=${machineId}`)).json();
    expect(r.advisory).toMatch(/not a release result/);
    expect(r.models.length).toBe(1);
    const m = r.models[0];
    expect(m).toMatchObject({ testName: 'Hardness (mean of 5 tablets) (DEMO simulated lab)', demo: true, approvedBy: 'QA.P4', spec: { text: '85 to 105 N' } });
    expect(m.predictions[0]).toMatchObject({ batchNo: 'SB18', status: 'out', final: false, lab: null });
    expect(m.predictions[1]).toMatchObject({ batchNo: 'SB17', final: true, lab: null });         // lab result pending
    expect(m.predictions[2].batchNo).toBe('SB16');
    expect(typeof m.predictions[2].lab).toBe('number');
    const [sb] = await t.sql<{ id: number }[]>`select id::int from batches where batch_no = 'SB05'`;
    const one = (await call(t.app, viewer, 'GET', `/api/soft?batchId=${sb!.id}`)).json();
    expect(one.models[0].predictions).toEqual([expect.objectContaining({ batchNo: 'SB05', final: true })]);
    const live = (await call(t.app, viewer, 'GET', `/api/machines/${machineId}/live`)).json();
    expect(live.findings.some((f: { kind: string }) => f.kind === 'soft')).toBe(true);
  });

  it('closes the finding when the running batch is predicted back inside the spec', async () => {
    mlInSpec = true;
    await runSoft(t.sql, fakeMl);
    const [f] = await t.sql<{ closed_at: Date | null; detail: { closedBecause: string } }[]>`select closed_at, detail from findings where kind = 'soft'`;
    expect(f!.closed_at).not.toBeNull();
    expect(f!.detail.closedBecause).toMatch(/back inside the spec/);
    mlInSpec = false;
  });
});
