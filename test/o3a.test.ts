import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addEquipment, call, freshApp, login, person, sign, type TestApp } from './helpers.js';
import { runAlarms, runCalcTags } from '../server/jobs.js';
import { seedSignedLimits } from '../server/demo.js';
import { holdLast } from '../server/mldata.js';
import { count, dur, num, onOff, unitText } from '../web/src/fmt.js';
import { groupSignIns } from '../web/src/pages/Audit.js';

// Findings HI-1 (only signed limits are used) and HI-5 (calculated tags: rates never negative, good when the inputs
// are good) from the 4 Dec 2026 screen check, plus small display rules.
let t: TestApp;
let eng: string, qa: string;
let connId: number;
let collector: { name: string; key: string };
const edge = (url: string, payload: object) =>
  t.app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${collector.name}:${collector.key}` }, payload });
const tagId = async (name: string) => (await t.owner<{ id: number }[]>`select id::int from tags where name = ${name}`)[0]!.id;

beforeAll(async () => {
  t = await freshApp();
  person('eng.o3', ['historian.data.read', 'historian.connection.edit', 'historian.tag.edit']);
  person('qa.o3', ['historian.data.read', 'historian.limit.sign']);
  eng = (await login(t.app, 'eng.o3')).cookie;
  qa = (await login(t.app, 'qa.o3')).cookie;
  const item = addEquipment(t.master, 'AHU-09', 'AHU');
  const machineId = (await call(t.app, eng, 'POST', '/api/machines', { itemId: item })).json().id;
  collector = (await call(t.app, eng, 'POST', '/api/collectors', { name: 'edge-o3' })).json();
  connId = (await call(t.app, eng, 'POST', '/api/connections', { collectorId: 1, name: 'AHU MQTT', kind: 'mqtt', endpoint: '127.0.0.1:1883', machineId })).json().id;
  const r = await call(t.app, eng, 'POST', '/api/tags/import', { connectionId: connId, items: [
    { ref: 'dp', name: 'RoomDP', unit: 'Pa' }, { ref: 'good', name: 'GoodCount', unit: 'tab' }, { ref: 'flow', name: 'Flow', unit: 'm3/h' }] });
  expect(r.statusCode).toBe(200);
});
afterAll(async () => { await t?.close(); });

describe('HI-1 alarms and reports use only QA-signed limits', () => {
  it('an unsigned limit opens no alarm and shows as not signed; once QA signs it, the same excursion alarms', async () => {
    const dp = await tagId('AHU-09.RoomDP');
    await t.owner`insert into tag_limits (tag_id, version, action_lo, alert_lo, delay_s) values (${dp}, 1, 10, 12, 0)`;   // e.g. an old demo seed
    const t0 = Date.now() - 300_000;
    await edge('/edge/v1/samples', { samples: [[0, 15], [10, 8], [20, 7], [100, 7], [200, 15], [290, 15]].map(([s, v]) => [dp, t0 + s! * 1000, v, null, 0, null]) });
    await runAlarms(t.sql, Date.now(), { tags: [dp], fromMs: t0 - 1000 });
    expect((await t.owner`select count(*)::int as n from alarms where tag_id = ${dp}`)[0]!.n).toBe(0);
    const tags = (await call(t.app, eng, 'GET', '/api/tags')).json() as { id: number; limitVersion: number; limitSignatureId: number | null }[];
    expect(tags.find((x) => x.id === dp)).toMatchObject({ limitVersion: 1, limitSignatureId: null });
    const day = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    const rep = (await call(t.app, eng, 'GET', `/api/reports/daily?day=${day}`)).json() as { tags: { tagId: number; limits: unknown; actionS: number }[] };
    expect(rep.tags.find((x) => x.tagId === dp)).toMatchObject({ limits: null, actionS: 0 });

    const ok = await sign(t.app, qa, 'limits.set', { tagId: dp, alertLo: 12, alertHi: null, actionLo: 10, actionHi: null, delayS: 0 }, 'qa.o3');
    expect(ok.location).toMatch(/^\/#signed=/);
    await runAlarms(t.sql, Date.now(), { tags: [dp], fromMs: t0 - 1000 });
    const a = await t.owner<{ level: string; limit_version: number }[]>`select level, limit_version from alarms where tag_id = ${dp} order by level`;
    expect(a.map((x) => [x.level, x.limit_version])).toEqual([['action', 2], ['alert', 2]]);
  });
  it('the demo seed makes signed limits (a DEMO-ONLY signer, with a signature row and an audit line)', async () => {
    const flow = await tagId('AHU-09.Flow');
    expect(await t.owner.begin((tx) => seedSignedLimits(tx, flow, 'AHU-09.Flow', { alertLo: null, alertHi: 50, actionLo: null, actionHi: 60, delayS: 60 }))).toBe(true);
    const [l] = await t.sql`select l.version, s.signer_name, s.meaning from signed_limits l join signatures s on s.id = l.signature_id where l.tag_id = ${flow}`;
    expect(l).toMatchObject({ version: 1, meaning: 'Approved tag limits' });
    expect(l!.signer_name).toMatch(/demo seed/);
    expect(await t.owner.begin((tx) => seedSignedLimits(tx, flow, 'AHU-09.Flow', { alertLo: null, alertHi: 1, actionLo: null, actionHi: 2, delayS: 0 }))).toBe(false);
    const [aud] = await t.owner`select action, new_value->>'signed' as signed from audit_log where action = 'limits.seed' and object_id = ${String(flow)}`;
    expect(aud).toMatchObject({ action: 'limits.seed', signed: 'true' });
  });
});

describe('HI-5 calculated tags', () => {
  it('a counter that resets gives a rate of 0, never negative; a held input from a connected machine is good', async () => {
    const good = await tagId('AHU-09.GoodCount');
    const flow = await tagId('AHU-09.Flow');
    const now = Date.now();
    // counter reset 3 min ago (new batch); flow last sent 30 min ago (it has not changed since)
    await edge('/edge/v1/samples', { samples: [[good, now - 300_000, 5000, null, 0, null], [good, now - 180_000, 10, null, 0, null], [good, now - 60_000, 40, null, 0, null],
      [flow, now - 1800_000, 12.5, null, 0, null]] });
    await t.owner`insert into connection_status (connection_id, state, since) values (${connId}, 'connected', now())
      on conflict (connection_id) do update set state = 'connected'`;
    const mk = async (name: string, expression: string) => (await call(t.app, eng, 'POST', '/api/tags/calc', { name, expression })).json().id as number;
    const rate = await mk('AHU-09.GoodRate', 'rate([AHU-09.GoodCount], 10)');
    const held = await mk('AHU-09.Flow2', '[AHU-09.Flow] * 2');
    const undef = await mk('AHU-09.Undef', '[AHU-09.Flow] / ([AHU-09.Flow] - [AHU-09.Flow])');
    await runCalcTags(t.sql, now);
    const v = async (id: number) => (await t.owner<{ value: number | null; quality: number }[]>`select value, quality from samples where tag_id = ${id}`)[0];
    expect(await v(rate)).toEqual({ value: 0, quality: 0 });
    expect(await v(held)).toEqual({ value: 25, quality: 0 });
    expect(await v(undef)).toBeUndefined();                // good inputs, no result (0 / 0): nothing stored, not "bad"
    // the same held input while its machine connection is down: uncertain
    await t.owner`update connection_status set state = 'error' where connection_id = ${connId}`;
    await runCalcTags(t.sql, now + 20_000);
    const [last] = await t.owner<{ quality: number }[]>`select quality from samples where tag_id = ${held} order by ts desc limit 1`;
    expect(last!.quality).toBe(1);
  });
});

describe('display rules', () => {
  it('numbers in Indian grouping, units as written, one duration style, on/off in words', () => {
    expect([num(123456.7), num(12345.6), num(1234.5), num(12.345), count(1234567)]).toEqual(['1,23,457', '12,346', '1,235', '12.35', '12,34,567']);
    expect([unitText('degC'), unitText('m3/h'), unitText('/m3'), unitText('mm/s')]).toEqual(['°C', 'm³/h', '/m³', 'mm/s']);
    expect([dur(45), dur(3600), dur(5400), dur(3 * 86400)]).toEqual(['45 s', '1 h', '1 h 30 min', '3.0 days']);
    expect([onOff(1, 'run'), onOff(0, 'run'), onOff(1)]).toEqual(['Running', 'Stopped', 'On']);
  });
  it('a run flag holds its last state between its (on change) values, at most 6 h', () => {
    expect(holdLast([0, 60, 120, 30000], [1, null, 0, null])).toEqual([1, 1, 0, null]);
    expect(holdLast([100, 200], [null, null], { t: 0, v: 1 })).toEqual([1, 1]);
  });
  it('sign-ins of one person close together show as one row', () => {
    const rows = [{ id: 3, at: '2026-12-04T13:12:16Z', actor: 'A', action: 'login' }, { id: 2, at: '2026-12-04T13:12:07Z', actor: 'A', action: 'login' },
      { id: 1, at: '2026-12-04T13:11:57Z', actor: 'A', action: 'login' }, { id: 0, at: '2026-12-04T12:00:00Z', actor: 'A', action: 'login' }];
    expect(groupSignIns(rows).map((r) => [r.id, r.times])).toEqual([[3, 3], [0, 1]]);
  });
});
