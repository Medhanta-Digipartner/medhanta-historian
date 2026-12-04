import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addEquipment, call, freshApp, login, person, sign, type TestApp } from './helpers.js';
import { runAlarms } from '../server/jobs.js';
import { DEMO_PRODUCTS, LEGACY_DEMO_PRODUCTS, demoSimProducts } from '../server/demo.js';
import { productLabel, productNames } from '../server/master.js';
import { stateWord, tagValue, UNSIGNED_LIMIT } from '../web/src/fmt.js';

// Findings R7-2 (old alarms raised on an unsigned limit are marked), R7-3 (product codes without a master product),
// R7-5 (maintenance "who": no admin / system accounts) and R7-6 (a state tag in words) from the 4 Dec 2026 screen check.
let t: TestApp;
let eng: string, qa: string, op: string;
let machineId: number;
let collector: { name: string; key: string };
const edge = (url: string, payload: object) =>
  t.app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${collector.name}:${collector.key}` }, payload });
const tagId = async (name: string) => (await t.owner<{ id: number }[]>`select id::int from tags where name = ${name}`)[0]!.id;

beforeAll(async () => {
  t = await freshApp();
  person('eng.o4', ['historian.data.read', 'historian.connection.edit', 'historian.tag.edit', 'historian.maintenance.plan']);
  person('qa.o4', ['historian.data.read', 'historian.limit.sign', 'historian.alarm.ack']);
  person('op.o4', ['historian.data.read', 'historian.alarm.ack']);
  eng = (await login(t.app, 'eng.o4')).cookie;
  qa = (await login(t.app, 'qa.o4')).cookie;
  op = (await login(t.app, 'op.o4')).cookie;
  const item = addEquipment(t.master, 'AHU-04', 'AHU');
  machineId = (await call(t.app, eng, 'POST', '/api/machines', { itemId: item })).json().id;
  collector = (await call(t.app, eng, 'POST', '/api/collectors', { name: 'edge-o4' })).json();
  const connId = (await call(t.app, eng, 'POST', '/api/connections', { collectorId: 1, name: 'AHU o4', kind: 'mqtt', endpoint: '127.0.0.1:1883', machineId })).json().id;
  expect((await call(t.app, eng, 'POST', '/api/tags/import', { connectionId: connId, items: [{ ref: 'rh', name: 'RoomRH', unit: '%RH' }] })).statusCode).toBe(200);
});
afterAll(async () => { await t?.close(); });

describe('R7-2 alarms raised on an unsigned limit are marked, and can still be acknowledged', () => {
  it('marks the old alarm (unsigned v1) in Alarms and the daily report, not the new one (signed v2)', async () => {
    const rh = await tagId('AHU-04.RoomRH');
    const t0 = Date.now() - 600_000;
    // an older release alarmed on an unsigned demo limit (v1): that alarm row is still there
    await t.owner`insert into tag_limits (tag_id, version, alert_hi, delay_s) values (${rh}, 1, 55, 0)`;
    await t.owner`insert into alarms (tag_id, limit_version, level, direction, limit_value, start_ts, end_ts, worst)
      values (${rh}, 1, 'alert', 'hi', 55, ${new Date(t0)}, ${new Date(t0 + 60_000)}, 57)`;
    // QA signs the limits (v2); a new excursion alarms on the signed version
    const ok = await sign(t.app, qa, 'limits.set', { tagId: rh, alertLo: null, alertHi: 55, actionLo: null, actionHi: null, delayS: 0 }, 'qa.o4');
    expect(ok.location).toMatch(/^\/#signed=/);
    await edge('/edge/v1/samples', { samples: [[200, 50], [300, 58], [400, 58], [500, 50], [590, 50]].map(([s, v]) => [rh, t0 + s! * 1000, v, null, 0, null]) });
    await runAlarms(t.sql, Date.now(), { tags: [rh], fromMs: t0 + 150_000 });

    const all = (await call(t.app, op, 'GET', '/api/alarms?state=all')).json() as { id: number; limitVersion: number; unsignedLimit: boolean }[];
    expect(all.map((a) => [a.limitVersion, a.unsignedLimit]).sort()).toEqual([[1, true], [2, false]]);
    const day = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    const rep = (await call(t.app, op, 'GET', `/api/reports/daily?day=${day}`)).json() as { alarms: { id: number; unsignedLimit: boolean }[] };
    const old = all.find((a) => a.limitVersion === 1)!;
    expect(rep.alarms.find((a) => a.id === old.id)?.unsignedLimit).toBe(true);
    expect(rep.alarms.filter((a) => a.id !== old.id).every((a) => a.unsignedLimit === false)).toBe(true);

    // it can still be acknowledged (alert level: a comment)
    expect((await call(t.app, op, 'POST', `/api/alarms/${old.id}/ack`, { comment: 'old demo alarm, limits were not signed then' })).statusCode).toBe(200);
    const unacked = (await call(t.app, op, 'GET', '/api/alarms?state=unacked')).json() as { id: number }[];
    expect(unacked.some((a) => a.id === old.id)).toBe(false);
    expect(UNSIGNED_LIMIT).toBe('raised on an unsigned limit (before QA signing)');
  });
});

describe('R7-3 product codes and master-data products', () => {
  it('a code master data does not know shows as "(no master product)"; unreadable master data makes no claim', async () => {
    t.master.products = async (codes) => new Map([['FG-PCM500', 'Paracetamol tablets 500 mg']].filter(([c]) => codes.includes(c!)) as [string, string][]);
    const names = await productNames(t.master, ['PARA500', 'MET850', 'FG-PCM500']);   // PARA500 = FG-PCM500 on the demo
    expect(productLabel(names, 'MET850')).toBe('MET850 (no master product)');
    expect(productLabel(names, 'FG-PCM500')).toBe('Paracetamol tablets 500 mg (FG-PCM500)');
    await t.owner`insert into batches (machine_id, batch_no, product, start_ts, end_ts, source)
      values (${machineId}, 'B-O4-1', 'MET850', now() - interval '3 hours', now() - interval '2 hours', 'tag'),
             (${machineId}, 'B-O4-2', 'FG-PCM500', now() - interval '1 hour', null, 'tag')`;
    const bs = (await call(t.app, op, 'GET', `/api/batches?machineId=${machineId}`)).json() as { batchNo: string; productName: string | null; productMissing: boolean }[];
    expect(bs.map((b) => [b.batchNo, b.productName, b.productMissing])).toEqual([['B-O4-2', 'Paracetamol tablets 500 mg', false], ['B-O4-1', null, true]]);
    t.master.products = async () => null;                                                  // not granted: just the code
    expect(productLabel(await productNames(t.master, ['MET850']), 'MET850')).toBe('MET850');
    delete t.master.products;
  });
  it('the demo simulator keeps its old codes where batches with them exist, else sends master product codes', async () => {
    expect(await demoSimProducts(t.sql)).toEqual(LEGACY_DEMO_PRODUCTS);                     // B-O4-1 is MET850
    await t.owner`delete from batches where product = any(${LEGACY_DEMO_PRODUCTS})`;
    expect(await demoSimProducts(t.sql)).toEqual(DEMO_PRODUCTS);
  });
});

describe('R7-5 maintenance "who"', () => {
  it('lists known people without admin, system and demo-seed accounts', async () => {
    person('superadmin', ['historian.data.read']);
    person('it.admin', ['historian.data.read']);
    await login(t.app, 'superadmin');
    await login(t.app, 'it.admin');
    await t.owner`insert into users (employee_id, username, full_name) values (gen_random_uuid(), 'k.rao', 'System Administrator Kumar')`;
    const ppl = (await call(t.app, eng, 'GET', '/api/people')).json() as { name: string }[];
    expect(ppl.map((p) => p.name).sort()).toEqual(['ENG.O4', 'OP.O4', 'QA.O4']);
  });
});

describe('R7-6 a state tag in words', () => {
  it('shows state codes as words, an unknown code as "state n", an average between codes as "mixed"', () => {
    expect([0, 1, 2, 3].map((v) => stateWord(v))).toEqual(['Stopped', 'Running', 'Fault', 'Changeover']);
    expect(stateWord(7)).toBe('state 7');
    expect(stateWord(1.5)).toBe('mixed');
    expect(stateWord(null)).toBe('-');
    expect(tagValue({ value: 1, role: 'state' })).toBe('Running');
    expect(tagValue({ value: 1, role: '' })).toBe('1.00');
  });
});
