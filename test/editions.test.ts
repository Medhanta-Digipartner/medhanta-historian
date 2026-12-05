import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addEquipment, call, freshApp, login, person, TEST_DATABASE_URL, type TestApp } from './helpers.js';
import { connect, type Sql } from '../server/db.js';
import { ingest } from '../server/routes/edge.js';
import { releaseState, runBatchesFromTrueBatch } from '../server/context.js';
import { runCpv } from '../server/cpv.js';
import { editionsOn, type Links } from '../server/links.js';

// TrueBatch editions: batch context, CPV, golden batch and soft-sensor lab values for capsule and injectable batches,
// not only tablets. Each edition is its own product and database with the same four views; here each is a stand-in
// schema of the test database. A batch keeps its edition, and its lots, release state and limits come from that
// edition only (the batch number C1 is in Tablets too, not released there). An edition not linked, or not readable,
// is skipped and the others keep working.

let t: TestApp;
let prov: Sql;
let links: Links;
const tag = Math.random().toString(36).slice(2, 8);
const S = { tabs: `ed_tabs_${tag}`, caps: `ed_caps_${tag}`, inj: `ed_inj_${tag}` };
let eng: string, qa: string;
const M: Record<'press' | 'filler' | 'vial', { id: number; tag: number }> = {} as never;
const MIN = 60_000, HOUR = 3600_000;
const T = Math.floor(Date.now() / MIN) * MIN;
const t0 = T - 12 * HOUR;
const at = (h: number) => new Date(t0 + h * HOUR);
const HOURS = [1, 3, 5, 7];

async function views(schema: string) {
  await prov.unsafe(`create schema ${schema};
    create table ${schema}.equipment_use_v1 (batch_number text, equipment_code text, equipment_type text, room_code text, step text, started_at timestamptz, ended_at timestamptz, step_name text);
    create table ${schema}.batch_fact_v1 (batch_number text, product_code text, status text, released boolean, released_at timestamptz);
    create table ${schema}.material_use_v1 (batch_number text, lot_number text, material_code text, quantity numeric, unit text, step text, step_name text);
    create table ${schema}.reading_v1 (batch_number text, parameter text, field text, value numeric, unit text, low_limit numeric, high_limit numeric, limit_of text);`);
}

/** One edition's batches on one machine: 4 finished batches of 1 h, the last not released; a reading per batch. */
async function batches(schema: string, prefix: string, machine: string, product: string, field: string, lo: number, hi: number, unit: string) {
  for (const [i, h] of HOURS.entries()) {
    const no = `${prefix}${i + 1}`;
    await prov.unsafe(`insert into ${schema}.equipment_use_v1 values ($1, $2, 'x', 'RM-1', 'fill/fill', $3, $4, 'Filling › Fill')`, [no, machine, at(h), at(h + 1)]);
    await prov.unsafe(`insert into ${schema}.batch_fact_v1 values ($1, $2, 'RELEASED', $3, $4)`, [no, product, i < 3, at(h + 1)]);
    await prov.unsafe(`insert into ${schema}.reading_v1 values ($1, $2, $3, $4, $5, $6, $7, 'mean')`, [no, `${field} check`, field, (lo + hi) / 2 + i, unit, lo, hi]);
  }
}

async function machine(code: string, type: string, tagName: string, unit: string, key: string, value: (h: number) => number) {
  const itemId = addEquipment(t.master, code, type);
  const id = (await call(t.app, eng, 'POST', '/api/machines', { itemId })).json().id as number;
  const conn = (await call(t.app, eng, 'POST', '/api/connections', { collectorId: 1, name: `OPC ${code}`, kind: 'opcua', endpoint: `opc.tcp://127.0.0.1:4840/${code}`, machineId: id })).json().id;
  const tagId = (await call(t.app, eng, 'POST', '/api/tags/import', { connectionId: conn, items: [{ ref: `ns=1;s=${code}`, name: tagName, unit }] })).json().tags[0].id as number;
  expect((await call(t.app, eng, 'PATCH', `/api/tags/${tagId}`, { cpp: true, specTestKey: key, reason: 'CPP of the batch record' })).statusCode).toBe(200);
  const rows: [number, number, number, null, 0, null][] = [];
  for (let ms = t0; ms <= T; ms += MIN) rows.push([tagId, ms, value((ms - t0) / HOUR), null, 0, null]);
  for (let i = 0; i < rows.length; i += 2000) await ingest(t.sql, null, rows.slice(i, i + 2000));
  return { id, tag: tagId };
}

beforeAll(async () => {
  prov = connect(TEST_DATABASE_URL);
  for (const s of Object.values(S)) await views(s);
  links = { truebatch: { sql: prov, schema: S.tabs }, truebatch_capsules: { sql: prov, schema: S.caps }, truebatch_injectables: { sql: prov, schema: S.inj } };
  t = await freshApp(undefined, links);
  person('eng.ed', ['historian.data.read', 'historian.connection.edit', 'historian.tag.edit', 'historian.model.train']);
  person('qa.ed', ['historian.data.read', 'historian.cpv.read']);
  eng = (await login(t.app, 'eng.ed')).cookie;
  qa = (await login(t.app, 'qa.ed')).cookie;
  await call(t.app, eng, 'POST', '/api/collectors', { name: 'edge-ed' });
  await t.owner`select ensure_partitions_range(${new Date(t0).toISOString().slice(0, 10)}::date, current_date + 1)`;
  M.press = await machine('PRESS-ED', 'Tablet press', 'TabletWeight', 'mg', 'weights', () => 200);
  M.filler = await machine('FILLER-ED', 'Capsule filler', 'FillWeight', 'mg', 'fill_weight', (h) => (h >= 7 && h < 8 ? 330 : 300));   // C4 out
  M.vial = await machine('VIAL-ED', 'Vial filler', 'FillVolume', 'mL', 'fill_volume', () => 2.05);

  await batches(S.tabs, 'T', 'PRESS-ED', 'FG-TAB', 'weights', 190, 210, 'mg');
  await batches(S.caps, 'C', 'FILLER-ED', 'FG-CAP', 'fill_weight', 290, 310, 'mg');
  await batches(S.inj, 'V', 'VIAL-ED', 'FG-INJ', 'fill_volume', 2.0, 2.1, 'mL');
  // an injectables batch of 20 days ago: found once Injectables is linked, though newer batches of other editions exist
  await prov.unsafe(`insert into ${S.inj}.equipment_use_v1 values ('V0', 'VIAL-ED', 'x', 'RM-1', 'fill/fill', $1, $2, 'Filling › Fill')`, [new Date(T - 20 * 24 * HOUR), new Date(T - 20 * 24 * HOUR + HOUR)]);
  await prov.unsafe(`insert into ${S.inj}.batch_fact_v1 values ('V0', 'FG-INJ-OLD', 'RELEASED', true, $1)`, [new Date(T - 19 * 24 * HOUR)]);
  await prov.unsafe(`insert into ${S.caps}.material_use_v1 values ('C1', 'CAP-LOT-1', 'RM-SHELL', 10, 'kg', 'disp/weigh', 'Dispensing › Weigh')`);
  // the same batch number in Tablets (another product's record), not released there and with its own lot: never mixed in
  await prov.unsafe(`insert into ${S.tabs}.batch_fact_v1 values ('C1', 'FG-OTHER', 'IN_PROGRESS', false, null)`);
  await prov.unsafe(`insert into ${S.tabs}.material_use_v1 values ('C1', 'TAB-LOT-9', 'RM-OTHER', 1, 'kg', 'disp/weigh', 'Dispensing › Weigh')`);
});
afterAll(async () => {
  await t?.close();
  for (const s of Object.values(S)) await prov?.unsafe(`drop schema if exists ${s} cascade`);
  await prov?.end();
});

describe('TrueBatch editions: Tablets, Capsules and Injectables batches', () => {
  it('keeps working with only some editions linked, or one not readable', async () => {
    expect(editionsOn({ truebatch_injectables: links.truebatch_injectables })).toEqual(['truebatch_injectables']);
    const some: Links = { truebatch_capsules: links.truebatch_capsules, truebatch_injectables: { sql: prov, schema: 'no_such_schema' } };
    expect(await runBatchesFromTrueBatch(t.sql, t.master, some)).toBe(4);
    const rs = await releaseState(some, ['C1', 'C4']);
    expect(rs?.get('C1')).toMatchObject({ known: true, released: true, edition: 'truebatch_capsules' });
    expect(rs?.get('C4')).toMatchObject({ known: true, released: false });
    expect(await releaseState({}, ['C1'])).toBeNull();
  });

  it('opens the batches of every linked edition, each with its edition', async () => {
    expect(await runBatchesFromTrueBatch(t.sql, t.master, links)).toBe(9);   // T1-T4 and V0-V4; C1-C4 are there
    expect(await runBatchesFromTrueBatch(t.sql, t.master, links)).toBe(0);
    const bs = (await call(t.app, eng, 'GET', '/api/batches?limit=50')).json() as { batchNo: string; source: string; edition: string }[];
    const ed = Object.fromEntries(bs.map((b) => [b.batchNo, b.edition]));
    expect(ed).toMatchObject({ T1: 'truebatch', C1: 'truebatch_capsules', C4: 'truebatch_capsules', V0: 'truebatch_injectables', V1: 'truebatch_injectables', V4: 'truebatch_injectables' });
    expect(bs.every((b) => b.source === 'truebatch')).toBe(true);
    expect((await call(t.app, eng, 'GET', '/api/links')).json()).toEqual({ truebatch: true, editions: ['truebatch', 'truebatch_capsules', 'truebatch_injectables'], ops: false, lims: false });
    const [pub] = await t.owner<{ edition: string }[]>`select edition from report.batch_v1 where batch_no = 'V2'`;
    expect(pub!.edition).toBe('truebatch_injectables');
  });

  it('gives a capsule batch its lots and release state from TrueBatch Capsules only', async () => {
    const [c1] = await t.sql<{ id: number }[]>`select id::int from batches where batch_no = 'C1'`;
    const d = (await call(t.app, eng, 'GET', `/api/batches/${c1!.id}/context`)).json();
    expect(d.batch).toMatchObject({ edition: 'truebatch_capsules', product: 'FG-CAP' });
    expect(d.materials).toEqual([expect.objectContaining({ lot_number: 'CAP-LOT-1', edition: 'truebatch_capsules' })]);
    expect(d.release).toMatchObject({ known: true, released: true, edition: 'truebatch_capsules', eligible: true });
    const c = (await call(t.app, eng, 'GET', `/api/context?machineId=${M.filler.id}&from=${at(0).toISOString()}&to=${at(4).toISOString()}`)).json();
    expect(c.batches.map((b: { batchNo: string; edition: string }) => `${b.batchNo}:${b.edition}`)).toEqual(['C1:truebatch_capsules', 'C2:truebatch_capsules']);
  });

  it('golden batch candidates of capsules and injectables come from their own edition', async () => {
    const caps = (await call(t.app, eng, 'GET', `/api/ml/golden/candidates?machineId=${M.filler.id}&product=FG-CAP`)).json();
    expect(caps.eligible).toBe(3);
    expect(caps.rows.find((r: { batchNo: string }) => r.batchNo === 'C1').qa).toMatchObject({ released: true, eligible: true });
    expect(caps.rows.find((r: { batchNo: string }) => r.batchNo === 'C4').qa).toMatchObject({ released: false, eligible: false });
    expect(caps.linked).toMatchObject({ truebatch: true, editions: ['truebatch', 'truebatch_capsules', 'truebatch_injectables'] });
    const inj = (await call(t.app, eng, 'GET', `/api/ml/golden/candidates?machineId=${M.vial.id}&product=FG-INJ`)).json();
    expect(inj.eligible).toBe(3);
  });

  it('CPV takes the validated range from the batch record of the batch\'s own edition', async () => {
    expect(await runCpv(t.sql, links)).toBe(13);   // 4 batches x 1 CPP per edition, and V0 (no values kept that long)
    const rows = await t.sql<{ batch_no: string; in_range: boolean; valid_source: string; valid_lo: number; valid_hi: number; valid_ref: string }[]>`
      select batch_no, in_range, valid_source, valid_lo, valid_hi, valid_ref from cpv_parameters order by batch_no`;
    const by = Object.fromEntries(rows.map((r) => [r.batch_no, r]));
    expect(by.C1).toMatchObject({ valid_source: 'truebatch', valid_lo: 290, valid_hi: 310, in_range: true });
    expect(by.C1!.valid_ref).toMatch(/^TrueBatch Capsules batch record C1/);
    expect(by.C4).toMatchObject({ in_range: false });
    expect(by.V2).toMatchObject({ valid_source: 'truebatch', valid_lo: 2, valid_hi: 2.1, in_range: true });
    expect(by.V2!.valid_ref).toMatch(/^TrueBatch Injectables batch record V2/);
    expect(by.T1!.valid_ref).toMatch(/^TrueBatch Tablets batch record T1/);
    const o = (await call(t.app, qa, 'GET', '/api/cpv/overview')).json();
    expect(o.rows.map((r: { product: string; outOfRange: number }) => `${r.product}:${r.outOfRange}`).sort()).toEqual(['FG-CAP:1', 'FG-INJ:0', 'FG-TAB:0']);
  });

  it('soft sensors find the in-process readings of injectable batches as lab values', async () => {
    const r = (await call(t.app, eng, 'GET', `/api/ml/soft/tests?machineId=${M.vial.id}&product=FG-INJ`)).json();
    expect(r.links.truebatch).toBe(true);
    expect(r.tests).toEqual([expect.objectContaining({ source: 'truebatch', key: 'fill_volume', pairs: 4, unit: 'mL' })]);
  });
});
