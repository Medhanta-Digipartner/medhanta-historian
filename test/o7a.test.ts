import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addEquipment, call, freshApp, login, person, TEST_DATABASE_URL, type TestApp } from './helpers.js';
import { connect, type Sql } from '../server/db.js';
import { ingest } from '../server/routes/edge.js';
import { runCpv } from '../server/cpv.js';
import { leadWorkOrders, type Links } from '../server/links.js';
import { setProductCodes } from '../server/master.js';
import { recommend } from '../server/maintenance.js';
import { rangeText } from '../web/src/fmt.js';
import { leadText } from '../web/src/components/Rec.js';

// Findings of the 1.28.30 screen check (5 Dec 2026):
//   R10-4 CPV rows stopped at the first chunk of a backlog (one chunk per 10-minute run); a range with one limit read "- – 600 N".
//   R10-5 the published CPV / note / batch views gave the machine's product code, not the master code QMS matches on.
//   R10-6 a recommendation planned in LEAD still offered "Plan it" (no read of LEAD's work orders).

let t: TestApp;
let prov: Sql;
let links: Links;
let eng: string;
let machineId: number, tagId: number;
const schema = `lead_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const HOUR = 3600_000;
const now = Math.floor(Date.now() / 60_000) * 60_000;

beforeAll(async () => {
  prov = connect(TEST_DATABASE_URL);
  await prov.unsafe(`create schema ${schema};
    create table ${schema}.work_order_v1 (work_order_id bigint, number text, status text, target_date date, assigned_to_name text, source_ref text)`);
  links = { logbook: { sql: prov, schema } };
  t = await freshApp(undefined, links);
  person('eng.o7', ['historian.data.read', 'historian.connection.edit', 'historian.tag.edit', 'historian.maintenance.plan']);
  eng = (await login(t.app, 'eng.o7')).cookie;
  machineId = (await call(t.app, eng, 'POST', '/api/machines', { itemId: addEquipment(t.master, 'PRESS-O7', 'Tablet press') })).json().id;
  await call(t.app, eng, 'POST', '/api/collectors', { name: 'edge-o7' });
  const conn = (await call(t.app, eng, 'POST', '/api/connections', { collectorId: 1, name: 'OPC', kind: 'opcua', endpoint: 'opc.tcp://127.0.0.1:4840/x', machineId })).json().id;
  tagId = (await call(t.app, eng, 'POST', '/api/tags/import', { connectionId: conn, items: [{ ref: 'ns=1;s=F', name: 'MainForce', unit: 'kN' }] })).json().tags[0].id;
  expect((await call(t.app, eng, 'PATCH', `/api/tags/${tagId}`, { cpp: true, reason: 'CPP of compression' })).statusCode).toBe(200);
  await t.owner`select ensure_partitions_range(${new Date(now - 4 * 86400_000).toISOString().slice(0, 10)}::date, current_date + 1)`;
});
afterAll(async () => {
  await t?.close();
  await prov?.unsafe(`drop schema if exists ${schema} cascade`);
  await prov?.end();
});

const batch = (no: string, product: string, endAgoH: number) => t.owner`insert into batches (machine_id, batch_no, product, start_ts, end_ts, source)
  values (${machineId}, ${no}, ${product}, ${new Date(now - (endAgoH + 1) * HOUR)}, ${new Date(now - endAgoH * HOUR)}, 'tag')`;

describe('R10-4 CPV works through the whole backlog', () => {
  it('adds every finished batch in one run, chunk after chunk, and moves past batches still waiting for values', async () => {
    for (let i = 0; i < 7; i++) await batch(`OLD${i}`, i < 5 ? 'PARA500' : 'MET850', 50 + i * 2);      // 2-3 days ago, no values (row with n = 0)
    for (let i = 0; i < 3; i++) await batch(`WAIT${i}`, 'PARA500', 7 - i);                          // a few hours ago, no values yet: passed over
    await batch('NEW1', 'PARA500', 2);                                                               // 2 h ago, with values
    const rows: [number, number, number, null, 0, null][] = [];
    for (let ms = now - 3 * HOUR; ms < now - 2 * HOUR; ms += 60_000) rows.push([tagId, ms, 15, null, 0, null]);
    await ingest(t.sql, null, rows);
    // chunks of 3, oldest first: OLD6-4, OLD3-1, OLD0 + WAIT0-1 (passed over), WAIT2 + NEW1
    expect(await runCpv(t.sql, {}, now, 3)).toBe(8);
    const got = await t.sql<{ batch_no: string; n: number }[]>`select batch_no, n from cpv_parameters order by end_ts`;
    expect(got.map((r) => r.batch_no)).toEqual(['OLD6', 'OLD5', 'OLD4', 'OLD3', 'OLD2', 'OLD1', 'OLD0', 'NEW1']);
    expect(got.at(-1)!.n).toBe(60);
    expect(await runCpv(t.sql, {}, now, 3)).toBe(0);
  });

  it('writes a range with one limit as "≤ 600 N" or "≥ 5 kN"', () => {
    expect(rangeText(null, 600, 'N')).toBe('≤ 600.0 N');
    expect(rangeText(5, null, 'kN')).toBe('≥ 5.00 kN');
    expect(rangeText(190, 210, 'mg')).toBe('190.0 – 210.0 mg');
    expect(rangeText(null, null)).toBe('none');
  });
});

describe('R10-5 published views give the master product code', () => {
  it('maps the machine code to the master code and keeps the machine code in a last column', async () => {
    await setProductCodes(t.sql, new Map([['PARA500', 'FG-PCM500']]));
    const p = await t.owner<{ product_code: string; machine_product_code: string }[]>`
      select distinct product_code, machine_product_code from report.cpv_parameter_v1 order by 1`;
    expect(p).toEqual([{ product_code: 'FG-PCM500', machine_product_code: 'PARA500' }, { product_code: 'MET850', machine_product_code: 'MET850' }]);
    const b = await t.owner`select distinct product, machine_product_code from report.batch_v1 order by 1`;
    expect(b).toEqual([{ product: 'FG-PCM500', machine_product_code: 'PARA500' }, { product: 'MET850', machine_product_code: 'MET850' }]);
    // no map: the code as the machine sends it
    await setProductCodes(t.sql, new Map());
    expect((await t.owner`select distinct product_code from report.cpv_parameter_v1 order by 1`).map((r) => r.product_code)).toEqual(['MET850', 'PARA500']);
  });

  it('adds machine_product_code at the END of each view (nothing renamed or moved)', async () => {
    const cols = async (v: string) => (await t.owner<{ c: string }[]>`select column_name as c from information_schema.columns
      where table_schema = 'report' and table_name = ${v} order by ordinal_position`).map((r) => r.c);
    expect(await cols('cpv_report_v1')).toEqual(['report_id', 'product_code', 'product_name', 'period_from', 'period_to', 'conclusion', 'summary',
      'approved_by', 'approved_at', 'scope', 'read_at', 'data_as_of', 'machine_product_code']);
    expect((await cols('cpv_parameter_v1')).slice(-3)).toEqual(['read_at', 'data_as_of', 'machine_product_code']);
    expect((await cols('deviation_note_v1')).slice(-2)).toEqual(['sent_by', 'machine_product_code']);
    expect(await cols('batch_v1')).toEqual(['batch_ref', 'equipment_id', 'batch_no', 'product', 'start_ts', 'end_ts', 'source', 'read_at', 'data_as_of', 'machine_product_code',
      'edition']);   // TrueBatch edition of the batch (0013), added at the end too
    const [o] = await t.owner<{ o: string[] }[]>`select reloptions as o from pg_class where oid = 'report.cpv_report_v1'::regclass`;
    expect(o!.o).toContain('security_barrier=true');
  });
});

describe('R10-6 a recommendation planned in LEAD', () => {
  it('shows the LEAD work order and refuses planning it again here', async () => {
    const [m] = await t.owner<{ id: number }[]>`insert into models (machine_id, kind, version, params, body) values (${machineId}, 'pdm', 1,
      ${t.owner.json({ tag: 'VibRMS', threshold: 4.5, mode: 'bearing' } as never)}, '{}') returning id::int`;
    const id = await recommend(t.sql, { id: m!.id, machine_id: machineId, params: { tag: 'VibRMS', threshold: 4.5, mode: 'bearing' } },
      { status: 'warn', rul_days: 6, rul_range_days: [4, 9], onset: Date.now() / 1000 - 8 * 86400, threshold: 4.5, baseline: { median: 1.6 }, series: { t: [1], value: [4] } });
    let list = (await call(t.app, eng, 'GET', `/api/maintenance?machineId=${machineId}`)).json();
    expect(list[0]).toMatchObject({ id, lead: null });
    await prov.unsafe(`insert into ${schema}.work_order_v1 values (5, 'WO-26-0005', 'open', '2026-12-23', 'Tech One', $1)`, [`historian:rec:${id}`]);
    list = (await call(t.app, eng, 'GET', `/api/maintenance?machineId=${machineId}`)).json();
    expect(list[0].lead).toEqual({ number: 'WO-26-0005', status: 'open', targetDate: '2026-12-23', assignee: 'Tech One' });
    const r = await call(t.app, eng, 'POST', `/api/maintenance/${id}/plan`, { date: '2026-12-20', assignee: 'Someone' });
    expect(r.statusCode).toBe(400);
    expect(r.json().problems[0]).toMatch(/Planned in LEAD already: work order WO-26-0005/);
    expect(leadText(list[0].lead)).toBe('Planned in LEAD: WO-26-0005 (by 23 Dec 2026, Tech One)');
    expect(leadText({ number: 'WO-26-0005', status: 'closed', targetDate: null, assignee: null })).toBe('Done in LEAD: WO-26-0005');
  });

  it('without a LEAD link (or no such view) nothing changes', async () => {
    expect(await leadWorkOrders({}, ['historian:rec:1'])).toBeNull();
    expect(await leadWorkOrders({ logbook: { sql: prov, schema: 'no_such_schema' } }, ['historian:rec:1'])).toBeNull();
  });
});
