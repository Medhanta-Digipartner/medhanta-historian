import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addEquipment, call, freshApp, login, person, sign, TEST_DATABASE_URL, type TestApp } from './helpers.js';
import { connect, type Sql } from '../server/db.js';
import { ingest } from '../server/routes/edge.js';
import { runAlarms } from '../server/jobs.js';
import { runBatchesFromTrueBatch } from '../server/context.js';
import { runCpv, validatedRange } from '../server/cpv.js';
import { runDeviationNotes, setPublicUrl } from '../server/notes.js';
import { parseLimitText, releaseDecision, type Links } from '../server/links.js';

// Historian upgrade phases 2 and 3: C1 batch context from TrueBatch, C3 true golden batch, A4 in-process CPV,
// C2 deviation notes (published like TrueBatch's), C4 recommendation view fields, C7 scan-at-the-machine link.
// The providers' report views are stand-in tables in a schema of the test database, read through a Links source.

let t: TestApp;
let prov: Sql;
let links: Links;
const schema = `prov_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
let eng: string, qa: string, viewer: string;
let machineId: number, itemId: string, weight: number, force: number;
const MIN = 60_000, HOUR = 3600_000;
const T = Math.floor(Date.now() / MIN) * MIN;
const t0 = T - 12 * HOUR;                                  // the timeline starts 12 h ago
const at = (h: number) => new Date(t0 + h * HOUR);
// TB1..TB4: finished batches of 1 h at hours 1, 3, 5, 7; TB5 is running since hour 11.5
const BATCHES = [1, 3, 5, 7].map((h, i) => ({ no: `TB${i + 1}`, start: at(h), end: at(h + 1) }));

const fakeMl = { call: async <T,>(path: string) => ({ path, fake: true }) as T };

beforeAll(async () => {
  prov = connect(TEST_DATABASE_URL);
  await prov.unsafe(`create schema ${schema}`);
  await prov.unsafe(`
    create table ${schema}.equipment_use_v1 (batch_number text, equipment_code text, equipment_type text, room_code text, step text, started_at timestamptz, ended_at timestamptz, step_name text);
    create table ${schema}.batch_fact_v1 (batch_number text, product_code text, status text, released boolean, released_at timestamptz);
    create table ${schema}.material_use_v1 (batch_number text, lot_number text, material_code text, quantity numeric, unit text, step text, step_name text);
    create table ${schema}.reading_v1 (batch_number text, parameter text, field text, unit text, low_limit numeric, high_limit numeric, limit_of text);
    create table ${schema}.coa_v1 (lot_number text, decision text, purpose text, coa_number text, decided_at timestamptz);
    create table ${schema}.result_v1 (lot_number text, test_key text, ipc_field text, limit_text text, unit text);
    create table ${schema}.running_batch_v1 (batch_number text, product_code text, stage_title text, step_title text, expected_finish_at timestamptz, expected_yield_percent numeric);`);
  const src = { sql: prov, schema };
  links = { truebatch: src, lims: src, ops: src };
  t = await freshApp(fakeMl, links);
  const ALL = ['historian.data.read', 'historian.connection.edit', 'historian.tag.edit', 'historian.model.train', 'historian.alarm.ack'];
  person('eng.p2', ALL);
  person('qa.p2', ['historian.data.read', 'historian.limit.sign', 'historian.model.approve', 'historian.cpv.read', 'historian.cpv.approve', 'historian.alarm.ack']);
  person('view.p2', ['historian.data.read']);
  eng = (await login(t.app, 'eng.p2')).cookie;
  qa = (await login(t.app, 'qa.p2')).cookie;
  viewer = (await login(t.app, 'view.p2')).cookie;
  itemId = addEquipment(t.master, 'PRESS-23', 'Tablet press');
  machineId = (await call(t.app, eng, 'POST', '/api/machines', { itemId })).json().id;
  await call(t.app, eng, 'POST', '/api/collectors', { name: 'edge-p2' });
  const conn = (await call(t.app, eng, 'POST', '/api/connections', { collectorId: 1, name: 'OPC', kind: 'opcua', endpoint: 'opc.tcp://127.0.0.1:4840/x', machineId })).json().id;
  const imp = (await call(t.app, eng, 'POST', '/api/tags/import', { connectionId: conn, items: [
    { ref: 'ns=1;s=W', name: 'TabletWeight', unit: 'mg' }, { ref: 'ns=1;s=F', name: 'MainForce', unit: 'kN' }] })).json();
  [weight, force] = imp.tags.map((x: { id: number }) => x.id);
  // the weight is a CPP mapped to the batch record's "weights" field; the force has a signed action limit of 50 kN
  expect((await call(t.app, eng, 'PATCH', `/api/tags/${weight}`, { cpp: true, specTestKey: 'weights', reason: 'CPP of compression' })).statusCode).toBe(200);
  expect((await sign(t.app, qa, 'limits.set', { tagId: force, alertLo: null, alertHi: null, actionLo: null, actionHi: 50, delayS: 0 }, 'qa.p2')).status).toBe(302);

  // one value a minute over 12 h: weight 200 mg (TB4 at 215 mg); force 40 kN with three 5-minute spikes to 60 kN:
  // two inside TB2 (one note, 2 excursions), one between batches (its own note)
  const rows: [number, number, number, null, 0, null][] = [];
  const tb4 = BATCHES[3]!;
  for (let ms = t0; ms <= T; ms += MIN) {
    rows.push([weight, ms, ms >= tb4.start.getTime() && ms < tb4.end.getTime() ? 215 : 200 + ((ms / MIN) % 3) - 1, null, 0, null]);
    const h = (ms - t0) / HOUR;
    const spike = (h >= 3.2 && h < 3.2 + 5 / 60) || (h >= 3.6 && h < 3.6 + 5 / 60) || (h >= 9.5 && h < 9.5 + 5 / 60);
    rows.push([force, ms, spike ? 60 : 40, null, 0, null]);
  }
  await t.owner`select ensure_partitions_range(${new Date(t0).toISOString().slice(0, 10)}::date, current_date + 1)`;
  for (let i = 0; i < rows.length; i += 2000) await ingest(t.sql, null, rows.slice(i, i + 2000));

  for (const b of BATCHES) {
    await prov.unsafe(`insert into ${schema}.equipment_use_v1 values ($1, 'PRESS-23', 'Tablet press', 'RM-1', 'compression/compress', $2, $3, 'Compression › Compress')`,
      [b.no, b.start, b.end]);
    await prov.unsafe(`insert into ${schema}.batch_fact_v1 values ($1, 'FG-X', 'RELEASED', $2, $3)`, [b.no, b.no !== 'TB4', b.end]);
    await prov.unsafe(`insert into ${schema}.reading_v1 values ($1, 'Weights of 20 tablets', 'weights', 'mg', 190, 210, 'mean')`, [b.no]);
    await prov.unsafe(`insert into ${schema}.coa_v1 values ($1, 'APPROVED', 'release', $2, $3)`, [b.no, `COA-${b.no}`, b.end]);
  }
  // TB1 also used the press earlier for pre-compression (a second step); TB5 is running
  await prov.unsafe(`insert into ${schema}.equipment_use_v1 values ('TB1', 'PRESS-23', 'Tablet press', 'RM-1', 'compression/pre', $1, $2, 'Compression › Pre-compress')`, [at(0.5), at(1)]);
  await prov.unsafe(`insert into ${schema}.equipment_use_v1 values ('TB5', 'PRESS-23', 'Tablet press', 'RM-1', 'compression/compress', $1, null, 'Compression › Compress')`, [at(11.5)]);
  await prov.unsafe(`insert into ${schema}.batch_fact_v1 values ('TB5', 'FG-X', 'IN_PROGRESS', false, null)`);
  await prov.unsafe(`insert into ${schema}.material_use_v1 values ('TB5', 'L-001', 'RM-PCM', 25.0, 'kg', 'dispensing/weigh', 'Dispensing › Weigh')`);
  await prov.unsafe(`insert into ${schema}.running_batch_v1 values ('TB5', 'FG-X', 'Compression', 'Compress', $1, 98.5)`, [at(13)]);
  // another machine's use is ignored (not a historian machine)
  await prov.unsafe(`insert into ${schema}.equipment_use_v1 values ('TB9', 'OTHER-1', 'Mixer', 'RM-2', 'mix/mix', $1, $2, 'Mix')`, [at(1), at(2)]);
});
afterAll(async () => {
  await t?.close();
  await prov?.unsafe(`drop schema if exists ${schema} cascade`);
  await prov?.end();
});

describe('C1 batch context from TrueBatch', () => {
  it('opens and closes batches with their steps from the equipment use, for historian machines only', async () => {
    expect(await runBatchesFromTrueBatch(t.sql, t.master, links)).toBe(5);
    const bs = await t.sql<{ batch_no: string; start_ts: Date; end_ts: Date | null; product: string; source: string }[]>`
      select batch_no, start_ts, end_ts, product, source from batches order by start_ts`;
    expect(bs.map((b) => b.batch_no)).toEqual(['TB1', 'TB2', 'TB3', 'TB4', 'TB5']);
    expect(bs.every((b) => b.source === 'truebatch' && b.product === 'FG-X')).toBe(true);
    expect(bs[0]!.start_ts.getTime()).toBe(at(0.5).getTime());          // from the first use (pre-compression)
    expect(bs[4]!.end_ts).toBeNull();                                    // still in use
    const [s] = await t.sql<{ n: number }[]>`select count(*)::int as n from batch_steps where batch_id = (select id from batches where batch_no = 'TB1')`;
    expect(s!.n).toBe(2);
    // a second run changes nothing; the end arrives when TrueBatch closes the use
    expect(await runBatchesFromTrueBatch(t.sql, t.master, links)).toBe(0);
    await prov.unsafe(`update ${schema}.equipment_use_v1 set ended_at = $1 where batch_number = 'TB5'`, [new Date(T - 10 * MIN)]);
    expect(await runBatchesFromTrueBatch(t.sql, t.master, links)).toBe(1);
    await prov.unsafe(`update ${schema}.equipment_use_v1 set ended_at = null where batch_number = 'TB5'`);
    expect(await runBatchesFromTrueBatch(t.sql, t.master, links)).toBe(1);
  });

  it('gives a window its batches and steps, and a batch its lots, release state and running step', async () => {
    const c = (await call(t.app, viewer, 'GET', `/api/context?machineId=${machineId}&from=${at(0).toISOString()}&to=${at(4).toISOString()}`)).json();
    expect(c.batches.map((b: { batchNo: string }) => b.batchNo)).toEqual(['TB1', 'TB2']);
    expect(c.steps.length).toBe(3);
    const [tb5] = await t.sql<{ id: number }[]>`select id::int from batches where batch_no = 'TB5'`;
    const d = (await call(t.app, viewer, 'GET', `/api/batches/${tb5!.id}/context`)).json();
    expect(d.materials).toEqual([expect.objectContaining({ lot_number: 'L-001', material_code: 'RM-PCM' })]);
    expect(d.release).toMatchObject({ known: true, released: false, eligible: false });
    expect(d.running).toMatchObject({ step_title: 'Compress', expected_yield_percent: 98.5 });
    expect((await call(t.app, viewer, 'GET', '/api/links')).json()).toEqual({ truebatch: true, editions: ['truebatch'], ops: true, lims: true });
  });

  it('a view that is not there (or not granted) reads as nothing, not an error', async () => {
    const r = await runBatchesFromTrueBatch(t.sql, t.master, { truebatch: { sql: prov, schema: 'no_such_schema' } });
    expect(r).toBe(0);
  });
});

describe('C3 true golden batch', () => {
  it('lists candidates with their QA state and builds a golden batch only from QA-released, CoA-approved batches', async () => {
    const c = (await call(t.app, eng, 'GET', `/api/ml/golden/candidates?machineId=${machineId}&product=FG-X`)).json();
    expect(c.eligible).toBe(3);
    const tb4 = c.rows.find((r: { batchNo: string }) => r.batchNo === 'TB4');
    expect(tb4.qa).toMatchObject({ released: false, coa: 'approved', eligible: false });
    const ids = Object.fromEntries(c.rows.map((r: { batchNo: string; id: number }) => [r.batchNo, r.id]));
    const bad = await call(t.app, eng, 'POST', '/api/ml/golden/train', { machineId, best: [ids.TB1, ids.TB2, ids.TB4] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().problems[0]).toMatch(/Not: TB4/);
    const ok = await call(t.app, eng, 'POST', '/api/ml/golden/train', { machineId, best: [ids.TB1, ids.TB2, ids.TB3], names: ['TabletWeight'] });
    expect(ok.statusCode).toBe(200);
    const [m] = await t.sql<{ params: { selection: { rule: string }; bestBatchNos: string[] } }[]>`select params from models where kind = 'golden'`;
    expect(m!.params.selection.rule).toBe('qa-released');
    expect(m!.params.bestBatchNos).toEqual(['TB1', 'TB2', 'TB3']);
  });

  it('a rejected release CoA makes a released batch ineligible', () => {
    expect(releaseDecision([{ lot_number: 'X', decision: 'APPROVED', purpose: 'release', coa_number: null, decided_at: null },
      { lot_number: 'X', decision: 'REJECTED', purpose: 'release', coa_number: null, decided_at: null }], 'X')).toBe('rejected');
    expect(releaseDecision([{ lot_number: 'X', decision: 'APPROVED', purpose: 'in_process', coa_number: null, decided_at: null }], 'X')).toBe('none');
  });
});

describe('A4 in-process CPV', () => {
  it('reads LIMS limit texts', () => {
    expect(parseLimitText('90.0 to 110.0 %')).toEqual({ lo: 90, hi: 110 });
    expect(parseLimitText('NLT 80.0 %')).toEqual({ lo: 80, hi: null });
    expect(parseLimitText('AV NMT 15.0')).toEqual({ lo: null, hi: 15 });
    expect(parseLimitText('Conforms')).toBeNull();
  });

  it('takes the validated range from TrueBatch first, then LIMS, then the signed historian limits', () => {
    const r = { batch_no: 'B1', tag_id: 7, key: 'k' };
    const tb = [{ batch_number: 'B1', field: 'k', parameter: 'K', low_limit: 1, high_limit: 2, limit_of: 'mean', unit: 'mg' }];
    const lims = [{ lot_number: 'B1', key: 'k', limit_text: '3 to 4' }];
    const signed = [{ tag_id: 7, action_lo: 5, action_hi: 6, version: 2 }];
    expect(validatedRange(r, tb, lims, signed)).toMatchObject({ lo: 1, hi: 2, source: 'truebatch' });
    expect(validatedRange(r, [], lims, signed)).toMatchObject({ lo: 3, hi: 4, source: 'lims' });
    expect(validatedRange(r, null, null, signed)).toMatchObject({ lo: 5, hi: 6, source: 'historian' });
    expect(validatedRange({ ...r, tag_id: 8 }, null, null, signed)).toMatchObject({ source: 'none' });
  });

  it('keeps one row per finished batch x CPP with the validated range, and flags the batch outside it', async () => {
    expect(await runCpv(t.sql, links)).toBe(4);                          // TB1..TB4 (TB5 is running)
    expect(await runCpv(t.sql, links)).toBe(0);
    const rows = await t.sql<{ batch_no: string; in_range: boolean; valid_source: string; valid_lo: number; avg: number }[]>`
      select batch_no, in_range, valid_source, valid_lo, avg from cpv_parameters order by batch_no`;
    expect(rows.map((r) => [r.batch_no, r.in_range, r.valid_source, r.valid_lo])).toEqual([
      ['TB1', true, 'truebatch', 190], ['TB2', true, 'truebatch', 190], ['TB3', true, 'truebatch', 190], ['TB4', false, 'truebatch', 190]]);
    // insert-only
    await expect(t.sql`update cpv_parameters set avg = 1`).rejects.toThrow();
  });

  it('trends a CPP across batches with signals; only CPV readers see it', async () => {
    expect((await call(t.app, viewer, 'GET', `/api/cpv/overview`)).statusCode).toBe(403);
    const o = (await call(t.app, qa, 'GET', `/api/cpv/overview`)).json();
    expect(o.rows).toEqual([expect.objectContaining({ product: 'FG-X', tagId: weight, batches: 4, outOfRange: 1 })]);
    const tr = (await call(t.app, qa, 'GET', `/api/cpv/trend?product=FG-X&tagId=${weight}`)).json();
    expect(tr.valid).toMatchObject({ lo: 190, hi: 210, source: 'truebatch' });
    expect(tr.rows.length).toBe(4);
    expect(tr.signals.join(' ')).toMatch(/Outside the validated range: TB4/);
    expect(tr.signals.join(' ')).toMatch(/near the edge/);
  });

  it('approves a CPV report in one e-signature and publishes it like Operations\' cpv_summary_v1', async () => {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' });
    const from = day.format(new Date(t0 - 86400_000)), to = day.format(new Date(T + 86400_000));
    const preview = (await call(t.app, qa, 'GET', `/api/cpv/summary?product=FG-X&from=${from}&to=${to}`)).json();
    expect(preview.parameters[0]).toMatchObject({ tagId: weight, batches: 4, outOfRange: ['TB4'] });
    // the engineer has no right to approve
    expect((await call(t.app, eng, 'POST', '/api/sign', { action: 'cpv.approve', payload: { product: 'FG-X', from, to, conclusion: 'ok' }, reason: 'try' })).statusCode).toBe(403);
    const s = await sign(t.app, qa, 'cpv.approve', { product: 'FG-X', from, to, conclusion: 'TB4 above the weight range: deviation raised; process otherwise in control.' }, 'qa.p2', 'Periodic CPV review');
    expect(s.status).toBe(302);
    const [r] = await t.owner<{ product_code: string; approved_by: string; conclusion: string; summary: { parameters: unknown[] }; scope: string }[]>`
      select product_code, approved_by, conclusion, summary, scope from report.cpv_report_v1`;
    expect(r).toMatchObject({ product_code: 'FG-X', approved_by: 'QA.P2', scope: 'in-process parameters (historian)' });
    expect(r!.summary.parameters.length).toBe(1);
    const p = await t.owner`select batch_number, valid_source, in_range, read_at, data_as_of from report.cpv_parameter_v1 order by batch_number`;
    expect(p.length).toBe(4);
  });
});

describe('C2 deviation notes', () => {
  it('turns action excursions into notes: one per tag per batch, one per tag per day without a batch', async () => {
    // P-13: the press ran between batches too (its state tag says so), so the excursion between batches alarms
    const [st] = await t.owner<{ id: number }[]>`insert into tags (name, connection_id, source_ref, machine_id, role)
      select 'PRESS-23.State', connection_id, 'ns=1;s=S', machine_id, 'state' from tags where id = ${force} returning id`;
    const on: [number, number, number, null, 0, null][] = [];
    for (let ms = t0; ms <= T; ms += 10 * MIN) on.push([st!.id, ms, 1, null, 0, null]);
    await ingest(t.sql, null, on);
    await runAlarms(t.sql, Date.now(), { tags: [force], fromMs: t0 });
    const [a] = await t.sql<{ n: number }[]>`select count(*)::int as n from alarms where level = 'action'`;
    expect(a!.n).toBe(3);
    await setPublicUrl(t.sql, 'https://historian.example.test/');
    expect(await runDeviationNotes(t.sql, t.master)).toBe(3);
    expect(await runDeviationNotes(t.sql, t.master)).toBe(0);
    const notes = await t.sql<{ id: number; batch_no: string | null; events: number; equipment_code: string; step: string | null; snapshot: { tags: { v: number[] }[] } }[]>`
      select id::int, batch_no, events, equipment_code, step, snapshot from deviation_notes order by event_at`;
    expect(notes.map((n) => [n.batch_no, n.events])).toEqual([['TB2', 2], [null, 1]]);
    expect(notes[0]).toMatchObject({ equipment_code: 'PRESS-23', step: 'Compression › Compress' });
    expect(Math.max(...notes[0]!.snapshot.tags[0]!.v.filter((x) => x != null))).toBe(60);   // the trend is kept with the note
  });

  it('publishes only what a person sent, in the TrueBatch note contract; closing needs an e-signature', async () => {
    const list = (await call(t.app, viewer, 'GET', '/api/deviation-notes')).json();
    expect(list.length).toBe(2);
    const [inBatch, noBatch] = list.sort((x: { eventAt: string }, y: { eventAt: string }) => x.eventAt.localeCompare(y.eventAt));
    expect((await call(t.app, viewer, 'POST', `/api/deviation-notes/${inBatch.id}/send`)).statusCode).toBe(403);
    expect((await call(t.app, qa, 'POST', `/api/deviation-notes/${inBatch.id}/send`)).statusCode).toBe(200);
    expect((await call(t.app, qa, 'POST', `/api/deviation-notes/${inBatch.id}/send`)).statusCode).toBe(400);
    expect((await sign(t.app, qa, 'note.close', { noteId: noBatch.id }, 'qa.p2', 'Between batches, no product exposed')).status).toBe(302);
    const v = await t.owner<{ source_ref: string; batch_number: string | null; decision: string; sent_at: Date | null; reference: string | null; trend_url: string; equipment_code: string; note: string }[]>`
      select source_ref, batch_number, decision, sent_at, reference, trend_url, equipment_code, note from report.deviation_note_v1 order by note_id`;
    expect(v[0]).toMatchObject({ source_ref: `historian:note:${inBatch.id}`, batch_number: 'TB2', decision: 'sent', reference: null, equipment_code: 'PRESS-23',
      trend_url: `https://historian.example.test/#/snapshot/${inBatch.id}` });
    expect(v[0]!.sent_at).toBeInstanceOf(Date);
    expect(v[0]!.note).toMatch(/2 excursions/);
    expect(v[1]).toMatchObject({ decision: 'closed', sent_at: null });
    const [closed] = await t.sql<{ decision_reason: string; signature_id: number }[]>`select decision_reason, signature_id::int from deviation_notes where id = ${noBatch.id}`;
    expect(closed).toMatchObject({ decision_reason: 'Between batches, no product exposed' });
    // the snapshot is readable on the screen
    const one = (await call(t.app, viewer, 'GET', `/api/deviation-notes/${inBatch.id}`)).json();
    expect(one.snapshot.tags[0].name).toBe('PRESS-23.MainForce');
  });

  it('alarms and findings carry the batch that was running', async () => {
    const al = (await call(t.app, viewer, 'GET', `/api/alarms?state=all&machineId=${machineId}`)).json();
    expect(al.map((x: { batchNo: string | null }) => x.batchNo).sort()).toEqual(['TB2', 'TB2', null].sort());
    const ex = await t.owner<{ batch_number: string | null }[]>`select batch_number from report.excursion_v1 where level = 'action' order by start_ts`;
    expect(ex.map((x) => x.batch_number)).toEqual(['TB2', 'TB2', null]);
  });
});

describe('C4 recommendation fields and C7 scan link', () => {
  it('the recommendation view has the fields a planned-maintenance reader needs', async () => {
    const cols = (await t.owner<{ c: string }[]>`select column_name as c from information_schema.columns where table_schema = 'report'
      and table_name = 'maintenance_recommendation_v1' order by ordinal_position`).map((r) => r.c);
    expect(cols.slice(0, 18)).toEqual(['recommendation_id', 'equipment_id', 'failure_mode', 'action', 'checks', 'priority', 'due_date', 'status', 'planned_for',
      'assignee', 'signal', 'remaining_days', 'created_at', 'closed_at', 'close_note', 'part_changed', 'read_at', 'data_as_of']);   // unchanged, in order
    expect(cols).toEqual(expect.arrayContaining(['source_ref', 'failure_mode_key', 'effect', 'repair_hours', 'signal_value', 'signal_threshold',
      'remaining_days_low', 'remaining_days_high', 'planned_stop_at', 'machine_url']));
  });

  it('a label link by master equipment id opens the machine; unknown equipment says so', async () => {
    const r = await t.app.inject({ method: 'GET', url: `/m/${itemId}` });
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe(`/#/m/${itemId}`);
    expect((await t.app.inject({ method: 'GET', url: '/m/not-an-id' })).statusCode).toBe(404);
    expect((await call(t.app, viewer, 'GET', `/api/machines/by-item/${itemId}`)).json()).toEqual({ machineId, equipment: { code: 'PRESS-23', name: 'PRESS-23 name' } });
    expect((await call(t.app, viewer, 'GET', `/api/machines/by-item/${randomUUID()}`)).json()).toEqual({ machineId: null, equipment: null });
    expect((await call(t.app, '', 'GET', `/api/machines/by-item/${itemId}`)).statusCode).toBe(401);
  });
});
