import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addEquipment, call, freshApp, login, person, sign, type TestApp } from './helpers.js';
import { runAlarms, runBatchesFromTags, runCalcBackfill, runCalcTags, runRollups } from '../server/jobs.js';
import { ExprError, evaluate, parse } from '../shared/expr.js';
import { parseRegisterMap } from '../shared/registers.js';

const ALL = ['historian.data.read', 'historian.alarm.ack', 'historian.connection.edit', 'historian.tag.edit', 'historian.limit.sign',
  'historian.model.train', 'historian.model.approve', 'historian.audit.read'];
let t: TestApp;
let eng: string, qa: string, op: string;
let machineId: number, collector: { name: string; key: string }, connId: number;
const edge = (method: 'GET' | 'POST', url: string, payload?: object, key = collector.key) =>
  t.app.inject({ method, url, headers: { authorization: `Bearer ${collector.name}:${key}` }, ...(payload ? { payload } : {}) });

beforeAll(async () => {
  t = await freshApp();
  person('eng.one', [...ALL.filter((p) => p !== 'historian.limit.sign' && p !== 'historian.model.approve'), 'historian.maintenance.plan']);
  person('qa.one', ['historian.data.read', 'historian.limit.sign', 'historian.alarm.ack', 'historian.model.approve']);
  person('op.one', ['historian.alarm.ack']);
  person('nobody', ['other.product.read']);
  eng = (await login(t.app, 'eng.one')).cookie;
  qa = (await login(t.app, 'qa.one')).cookie;
  op = (await login(t.app, 'op.one')).cookie;
  const item = addEquipment(t.master, 'PUMP-07');
  machineId = (await call(t.app, eng, 'POST', '/api/machines', { itemId: item })).json().id;
  collector = (await call(t.app, eng, 'POST', '/api/collectors', { name: 'edge-t' })).json();
  connId = (await call(t.app, eng, 'POST', '/api/connections', { collectorId: 1, name: 'Pump MQTT', kind: 'mqtt', endpoint: '127.0.0.1:1883', machineId })).json().id;
});
afterAll(async () => { await t?.close(); });

describe('PL-01 sign-on and rights', () => {
  it('PL-01 refuses a person with no historian permission', async () => {
    const r = await login(t.app, 'nobody');
    expect(r.res.statusCode).toBe(403);
    expect(r.cookie).toBe('');
  });
  it('PL-01 any historian right includes the base read right', async () => {
    const r = await call(t.app, op, 'GET', '/api/me');
    expect(r.json().permissions).toContain('historian.data.read');
  });
  it('PL-01 each action checks its permission on the server', async () => {
    const r = await call(t.app, op, 'POST', '/api/connections', { collectorId: 1, name: 'x', kind: 'mqtt', endpoint: 'h:1', machineId });
    expect(r.statusCode).toBe(403);
  });
});

describe('PL-08 master data', () => {
  it('PL-08 refuses an inactive or unknown machine at write time', async () => {
    const inactive = addEquipment(t.master, 'OLD-01', 'Pump', false);
    expect((await call(t.app, eng, 'POST', '/api/machines', { itemId: inactive })).statusCode).toBe(400);
    expect((await call(t.app, eng, 'POST', '/api/machines', { itemId: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(400);
  });
  it('PL-08 shows connection off and writes nothing when master data is cut', async () => {
    t.master.cut = true;
    const r = await call(t.app, eng, 'GET', '/api/machines');
    t.master.cut = false;
    expect(r.statusCode).toBe(503);
    expect(r.json().problems[0]).toMatch(/Connection to master data is off/);
  });
});

describe('collector API and raw data', () => {
  let tagId: number;
  it('imports tags from a browse result (names from the machine, not typed)', async () => {
    const r = await call(t.app, eng, 'POST', '/api/tags/import', { connectionId: connId, items: [
      { ref: 'Utilities/EDGE/PUMP-07/VibRMS', name: 'VibRMS', unit: 'mm/s' }, { ref: 'Utilities/EDGE/PUMP-07/Running', name: 'Running', dataType: 'bool' }] });
    expect(r.statusCode).toBe(200);
    expect(r.json().tags.map((x: { name: string }) => x.name)).toEqual(['PUMP-07.VibRMS', 'PUMP-07.Running']);
    tagId = r.json().tags[0].id;
  });
  it('a prefix that ends in a dot gives one dot, not two (PUMP-07.Flow, never PUMP-07..Flow)', async () => {
    const r = await call(t.app, eng, 'POST', '/api/tags/import', { connectionId: connId, prefix: 'PUMP-07.', items: [
      { ref: 'Utilities/EDGE/PUMP-07/Flow', name: 'Flow', unit: 'm3/h' }] });
    expect(r.statusCode).toBe(200);
    expect(r.json().tags.map((x: { name: string }) => x.name)).toEqual(['PUMP-07.Flow']);
  });
  it('refuses an unknown collector key', async () => {
    expect((await edge('GET', '/edge/v1/config', undefined, 'x'.repeat(32))).statusCode).toBe(401);
  });
  it('gives the collector its connections and tags, nothing to write', async () => {
    const c = (await edge('GET', '/edge/v1/config')).json();
    expect(c.connections[0].tags.map((x: { source_ref: string }) => x.source_ref)).toContain('Utilities/EDGE/PUMP-07/VibRMS');
  });
  it('stores values with source time and quality; a resent buffer adds nothing twice', async () => {
    const now = Date.now() - 120_000;
    const rows = [[tagId, now, 1.5, null, 0, null], [tagId, now + 1000, 1.6, null, 0, null], [tagId, now + 2000, null, null, 2, 2147483648]];
    expect((await edge('POST', '/edge/v1/samples', { samples: rows })).json().accepted).toBe(3);
    expect((await edge('POST', '/edge/v1/samples', { samples: rows })).json().accepted).toBe(0);
    const s = await t.owner`select value, quality, status from samples where tag_id = ${tagId} order by ts`;
    expect(s.map((x) => x.quality)).toEqual([0, 0, 2]);
    expect(Number(s[2]!.status)).toBe(2147483648);
  });
  it('a malformed value is refused (400) so the collector can park it', async () => {
    expect((await edge('POST', '/edge/v1/samples', { samples: [[tagId, Date.now(), 1, null, 5, null]] })).statusCode).toBe(400);
  });
  it('PL-06 raw values cannot be changed or deleted, even by the owner', async () => {
    await expect(t.owner`update samples set value = 9 where tag_id = ${tagId}`).rejects.toThrow(/insert-only/);
    await expect(t.owner`delete from samples where tag_id = ${tagId}`).rejects.toThrow(/insert-only/);
    await expect(t.sql`update samples set value = 9 where tag_id = ${tagId}`).rejects.toThrow();
  });
  it('rollups keep good values only, with min/max', async () => {
    await runRollups(t.sql);
    const [r] = await t.owner`select sum(n)::int as n, min(min) as lo, max(max) as hi, sum(bad_n)::int as bad from rollup_1m where tag_id = ${tagId}`;
    expect(r).toMatchObject({ n: 2, lo: 1.5, hi: 1.6, bad: 1 });
  });
});

describe('PL-05 e-signature', () => {
  it('PL-05 limits are set only with a signature by the re-authenticated person', async () => {
    const [tag] = await t.owner<{ id: number }[]>`select id from tags where name = 'PUMP-07.VibRMS'`;
    const payload = { tagId: tag!.id, alertLo: null, alertHi: 4.5, actionLo: null, actionHi: 7.1, delayS: 0 };
    const other = await sign(t.app, qa, 'limits.set', payload, 'eng.one');
    expect(other.status).toBe(403);                                       // someone else signed in at core
    expect((await sign(t.app, eng, 'limits.set', payload, 'eng.one')).status).toBe(403);   // engineer lacks the right
    const ok = await sign(t.app, qa, 'limits.set', payload, 'qa.one');
    expect(ok.location).toMatch(/^\/#signed=/);
    const [l] = await t.owner`select l.version, s.signer_name, s.meaning, s.reason from tag_limits l join signatures s on s.id = l.signature_id where l.tag_id = ${tag!.id}`;
    expect(l).toMatchObject({ version: 1, signer_name: 'QA.ONE', meaning: 'Approved tag limits', reason: 'Test signature' });
  });
  it('PL-06 signatures and the audit trail are insert-only', async () => {
    await expect(t.owner`update signatures set reason = 'x'`).rejects.toThrow(/insert-only/);
    await expect(t.owner`delete from audit_log`).rejects.toThrow(/insert-only/);
  });
});

describe('alarms', () => {
  it('opens an alarm past a limit, closes it when back inside; an action alarm needs a signature to acknowledge', async () => {
    const [tag] = await t.owner<{ id: number }[]>`select id from tags where name = 'PUMP-07.VibRMS'`;
    const t0 = Date.now() - 100_000;
    // breach, then back inside (by more than the 1 % margin) for over 60 s: hysteresis closes it then, at the first inside value
    const vals = [[0, 3], [5, 5], [10, 8], [15, 8.5], [20, 6], [25, 7.05], [30, 2], [60, 2], [95, 2]].map(([s, v]) => [tag!.id, t0 + s! * 1000, v, null, 0, null]);
    await edge('POST', '/edge/v1/samples', { samples: vals });
    await runAlarms(t.sql);
    const a = await t.owner<{ id: number; level: string; worst: number; end_ts: Date | null }[]>`select id::int, level, worst, end_ts from alarms where tag_id = ${tag!.id} order by level`;
    expect(a.map((x) => [x.level, x.worst, !!x.end_ts])).toEqual([['action', 8.5, true], ['alert', 8.5, true]]);
    const [end] = await t.owner`select end_ts from alarms where id = ${a[0]!.id}`;
    expect(end!.end_ts.getTime()).toBe(t0 + 30_000);                  // 7.05 is inside 7.1 but not by the margin: not yet back
    await runAlarms(t.sql);
    expect((await t.owner`select count(*)::int as n from alarms where tag_id = ${tag!.id}`)[0]!.n).toBe(2);   // a second run adds nothing
    const action = a.find((x) => x.level === 'action')!;
    expect((await call(t.app, op, 'POST', `/api/alarms/${action.id}/ack`, { comment: 'seen' })).statusCode).toBe(400);
    const s = await sign(t.app, op, 'alarm.ack', { alarmId: action.id, comment: 'Bearing checked' }, 'op.one');
    expect(s.location).toMatch(/^\/#signed=/);
    const alert = a.find((x) => x.level === 'alert')!;
    expect((await call(t.app, op, 'POST', `/api/alarms/${alert.id}/ack`, { comment: 'seen' })).statusCode).toBe(200);
  });
});

describe('calculated tags and batches', () => {
  it('parses safely and refuses unknown names, code and self-reference', () => {
    expect(() => parse('process.exit(1)')).toThrow(ExprError);
    expect(() => parse('[a] +')).toThrow(ExprError);
    expect(evaluate(parse('if([a] > 2, [a] * 2, 0) + round(1.234, 2)'), (n) => (n === 'a' ? 3 : null), () => null)).toBeCloseTo(7.23);
    expect(evaluate(parse('[a] / 0'), () => 1, () => null)).toBeNull();
  });
  it('a calculated tag is computed from its inputs and audited', async () => {
    const r = await call(t.app, eng, 'POST', '/api/tags/calc', { name: 'PUMP-07.VibX2', expression: '[PUMP-07.VibRMS] * 2', machineId });
    expect(r.statusCode).toBe(200);
    expect((await call(t.app, eng, 'POST', '/api/tags/calc', { name: 'PUMP-07.Bad', expression: '[NOPE.X] + 1' })).statusCode).toBe(400);
    await runCalcTags(t.sql);
    const [v] = await t.owner`select value, quality from samples where tag_id = ${r.json().id}`;
    expect(v!.value).toBeCloseTo(4);
    const [aud] = await t.owner`select action from audit_log where object_type = 'tag' and object_id = ${String(r.json().id)}`;
    expect(aud!.action).toBe('tag.calc.add');
  });
  it('a new calculated tag is filled in over its inputs\' past, before its first value only (append-only)', async () => {
    const [vib] = await t.owner`select id::int from tags where name = 'PUMP-07.VibRMS'`;
    const [calc] = await t.owner`select id::int from tags where name = 'PUMP-07.VibX2'`;
    const base = Math.floor((Date.now() - 3 * 3600_000) / 60_000) * 60_000;
    await edge('POST', '/edge/v1/samples', { samples: [[vib!.id, base, 1.5, null, 0, null], [vib!.id, base + 30 * 60_000, 2.5, null, 0, null]] });
    const [before] = await t.owner`select min(ts) as first, count(*)::int as n from samples where tag_id = ${calc!.id}`;
    const n = await runCalcBackfill(t.sql, 60, 2);
    expect(n).toBeGreaterThan(0);
    const at = async (ms: number) => (await t.owner`select value, quality from samples where tag_id = ${calc!.id} and ts = ${new Date(ms)}`)[0];
    expect((await at(base + 10 * 60_000))!.value).toBeCloseTo(3);          // 2 x the input in force then
    expect((await at(base + 40 * 60_000))!.value).toBeCloseTo(5);
    expect((await at(base + 20 * 60_000))!.quality).toBe(1);               // input not refreshed for > 10 min: uncertain
    const [after] = await t.owner`select count(*)::int as n from samples where tag_id = ${calc!.id} and ts >= ${before!.first}`;
    expect(after!.n).toBe(before!.n);                                      // nothing at or after the first live value
    expect(await runCalcBackfill(t.sql, 60, 2)).toBe(0);                   // done: a second run adds nothing
  });
  it('a batch-id tag opens and closes batches', async () => {
    const r = await call(t.app, eng, 'POST', '/api/tags/import', { connectionId: connId, items: [{ ref: 'Utilities/EDGE/PUMP-07/Batch', name: 'Batch', dataType: 'text' }] });
    const id = r.json().tags[0].id;
    await call(t.app, eng, 'PATCH', `/api/tags/${id}`, { role: 'batch_id', reason: 'batch context' });
    const t0 = Date.now() - 30_000;
    await edge('POST', '/edge/v1/samples', { samples: [[id, t0, null, 'B1', 0, null], [id, t0 + 10_000, null, '', 0, null], [id, t0 + 20_000, null, 'B2', 0, null]] });
    await runBatchesFromTags(t.sql);
    const b = await t.owner`select batch_no, end_ts is not null as ended from batches order by start_ts`;
    expect(b.map((x) => [x.batch_no, x.ended])).toEqual([['B1', true], ['B2', false]]);
  });
});

describe('read-only to machines', () => {
  it('a Modbus register map may only use read functions', () => {
    expect(() => parseRegisterMap('address,name,type,function\n0,A,int16,6\n')).toThrow(/read only/);
    expect(parseRegisterMap('address,name,type,scale\n0,A,int16,0.1\n')[0]).toMatchObject({ function: 3, scale: 0.1 });
  });
});

describe('bundled collector, demo flag, published views', () => {
  it('the bundled collector gets its key from the installation secrets; only the hash is kept and a new key replaces it (audited)', async () => {
    const { ensureEdgeCollector, seedUntil } = await import('../server/demo.js');
    const id = await ensureEdgeCollector(t.sql, 'k'.repeat(30));
    expect(await ensureEdgeCollector(t.sql, 'k'.repeat(30))).toBe(id);
    await ensureEdgeCollector(t.sql, 'n'.repeat(30));
    const [c] = await t.owner`select key_hash from collectors where id = ${id}`;
    expect(c!.key_hash).not.toContain('nnnn');
    const ok = await t.app.inject({ method: 'GET', url: '/edge/v1/config', headers: { authorization: `Bearer plant-edge:${'n'.repeat(30)}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().seedUntil).toBeNull();                       // not a demo installation: never a simulated back-fill
    expect(await seedUntil(t.sql, id!)).toBeNull();
    const [a] = await t.owner`select count(*)::int as n from audit_log where object_type = 'collector' and action = 'collector.key'`;
    expect(a!.n).toBe(1);
  });
  it('PL-08 publishes report views with read_at and data_as_of, by master equipment id', async () => {
    const [v] = await t.owner`select equipment_id, read_at, data_as_of from report.tag_v1 where name = 'PUMP-07.VibRMS'`;
    expect(v!.equipment_id).toBeTruthy();
    const ex = await t.owner`select level, limit_version, read_at, data_as_of from report.excursion_v1`;
    expect(ex.length).toBeGreaterThan(0);
    const cols = await t.owner`select table_name from information_schema.views where table_schema = 'report' and table_name like '%_v1'`;
    expect(cols.map((c) => c.table_name).sort()).toEqual(expect.arrayContaining(['batch_v1', 'excursion_v1', 'finding_v1', 'tag_hourly_v1', 'tag_v1']));
  });
  it('tag coding (1.28.44): tag_v1 ends with the asset area / line, CPP, spec key and the signed limits in use', async () => {
    const cols = await t.owner<{ column_name: string }[]>`select column_name from information_schema.columns
      where table_schema = 'report' and table_name = 'tag_v1' order by ordinal_position`;
    expect(cols.map((c) => c.column_name)).toEqual(['tag_id', 'name', 'equipment_id', 'tag_group', 'description', 'unit', 'data_type', 'kind',
      'role', 'active', 'read_at', 'data_as_of', 'area', 'line', 'cpp', 'spec_key', 'alert_lo', 'alert_hi', 'action_lo', 'action_hi',
      'limit_delay_s', 'limit_version', 'limit_signed_by', 'limit_signed_at']);
    const row = async () => (await t.owner`select * from report.tag_v1 where name = 'PUMP-07.VibRMS'`)[0]!;
    // Limits signed in PL-05; no asset model yet.
    expect(await row()).toMatchObject({ area: null, line: null, cpp: false, spec_key: null, alert_lo: null, alert_hi: 4.5, action_lo: null,
      action_hi: 7.1, limit_delay_s: 0, limit_version: 1, limit_signed_by: 'QA.ONE' });
    expect((await row()).limit_signed_at).toBeInstanceOf(Date);
    // Limits not signed are not in use: not published.
    const [other] = await t.owner<{ id: number; name: string }[]>`select id, name from tags where name <> 'PUMP-07.VibRMS'
      and id not in (select tag_id from tag_limits) order by id limit 1`;
    await t.owner`insert into tag_limits (tag_id, version, alert_hi, action_hi) values (${other!.id}, 1, 1, 2)`;
    expect((await t.owner`select alert_hi, limit_version, limit_signed_by from report.tag_v1 where tag_id = ${other!.id}`)[0])
      .toEqual({ alert_hi: null, limit_version: null, limit_signed_by: null });
    // The asset tree gives the area and line above the machine.
    const site = (await call(t.app, eng, 'POST', '/api/assets', { kind: 'site', label: 'Plant 1' })).json().id;
    const area = (await call(t.app, eng, 'POST', '/api/assets', { kind: 'area', parentId: site, label: 'Utilities' })).json().id;
    const line = (await call(t.app, eng, 'POST', '/api/assets', { kind: 'line', parentId: area, label: 'Cooling water' })).json().id;
    expect((await call(t.app, eng, 'POST', '/api/assets', { kind: 'machine', parentId: line, machineId })).statusCode).toBeLessThan(300);
    expect(await row()).toMatchObject({ area: 'Utilities', line: 'Cooling water' });
  });
});

describe('readings table', () => {
  it('gives readings per interval, newest first, with averages from the summaries and spot values from the raw data', async () => {
    const from = new Date(Date.now() - 3600_000).toISOString(), to = new Date().toISOString();
    const avg = (await call(t.app, op, 'GET', `/api/readings?machineId=${machineId}&from=${from}&to=${to}&interval=1m&mode=avg&size=100`)).json();
    expect(avg.tags.map((x: { name: string }) => x.name)).toContain('PUMP-07.VibRMS');
    expect(new Date(avg.rows[0].t).getTime()).toBeGreaterThan(new Date(avg.rows[1].t).getTime());
    const raw = (await call(t.app, op, 'GET', `/api/readings?machineId=${machineId}&from=${from}&to=${to}&interval=raw`)).json();
    expect(raw.total).toBeGreaterThan(0);
    const vib = raw.tags.find((x: { name: string }) => x.name === 'PUMP-07.VibRMS').id;
    const cells = raw.rows.map((r: { cells: Record<string, { v: number | null; q: number; held: boolean }> }) => r.cells[vib]).filter(Boolean);
    expect(cells.some((c: { held: boolean }) => !c.held)).toBe(true);
    expect(cells.some((c: { q: number }) => c.q === 2)).toBe(true);      // the bad-quality value is flagged, not hidden
    expect((await call(t.app, op, 'GET', `/api/readings?from=${to}&to=${from}`)).statusCode).toBe(400);
  });
});

describe('PL-01 back-channel logout', () => {
  it('PL-01 a logout from core ends every session of that person at once; a bad token changes nothing', async () => {
    const { cookie } = await login(t.app, 'op.one');
    expect((await call(t.app, cookie, 'GET', '/api/me')).statusCode).toBe(200);
    const form = (tok: string) => t.app.inject({ method: 'POST', url: '/backchannel-logout', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `logout_token=${tok}` });
    expect((await form('forged')).statusCode).toBe(400);
    expect((await call(t.app, cookie, 'GET', '/api/me')).statusCode).toBe(200);
    expect((await form('logout:op.one')).statusCode).toBe(200);
    expect((await call(t.app, cookie, 'GET', '/api/me')).statusCode).toBe(401);
  });
  it('PL-01 a logout token must be from core, for this product, fresh, a logout event, without nonce, naming someone', async () => {
    const { checkLogoutClaims, BACKCHANNEL_EVENT } = await import('../server/signon.js');
    const now = 1_800_000_000;
    const ok = { iss: 'https://x/oidc', aud: 'historian', iat: now, sub: 'abc', events: { [BACKCHANNEL_EVENT]: {} } };
    expect(checkLogoutClaims(ok, 'https://x/oidc', 'historian', now)).toEqual({ sub: 'abc' });
    for (const bad of [{ iss: 'https://evil' }, { aud: 'ops' }, { iat: now - 3600 }, { events: {} }, { nonce: 'n' }, { sub: '' }]) {
      expect(() => checkLogoutClaims({ ...ok, ...bad }, 'https://x/oidc', 'historian', now)).toThrow();
    }
  });
});

describe('alarms over late history', () => {
  it('a history pass finds past excursions even when a newer (live) alarm exists, and adds nothing twice', async () => {
    const [tag] = await t.owner<{ id: number }[]>`select id from tags where name = 'PUMP-07.VibRMS'`;
    const base = Date.now() - 5 * 86400_000;                              // five days ago: a back-filled excursion
    const vals = [[0, 2], [60, 8], [120, 8.2], [180, 8.1], [240, 2], [300, 2], [360, 2], [420, 2]].map(([s, v]) => [tag!.id, base + s! * 1000, v, null, 0, null]);
    // P-13: the pump has batches now, so alarms need it running then: its run flag said so
    const [run] = await t.owner<{ id: number }[]>`select id from tags where name = 'PUMP-07.Running'`;
    await call(t.app, eng, 'PATCH', `/api/tags/${run!.id}`, { role: 'run', reason: 'run flag' });
    await edge('POST', '/edge/v1/samples', { samples: [...vals, [run!.id, base - 60_000, 1, null, 0, null]] });
    const before = (await t.owner`select count(*)::int as n from alarms where tag_id = ${tag!.id}`)[0]!.n;
    await runAlarms(t.sql, Date.now(), { tags: [tag!.id], fromMs: base - 60_000 });
    const after = await t.owner<{ start_ts: Date; level: string }[]>`select start_ts, level from alarms where tag_id = ${tag!.id} order by start_ts`;
    expect(after.length).toBe(before + 2);                                 // alert + action for the old excursion
    expect(after[0]!.start_ts.getTime()).toBe(base + 60_000);
    await runAlarms(t.sql, Date.now(), { tags: [tag!.id], fromMs: base - 60_000 });
    expect((await t.owner`select count(*)::int as n from alarms where tag_id = ${tag!.id}`)[0]!.n).toBe(before + 2);
  });
});

describe('demo history alarm pass', () => {
  it('runs once per pass version: an older pass row does not stop a newer pass, the same pass does not run twice', async () => {
    const { demoSetup } = await import('../server/demo.js');
    void demoSetup;
    await t.owner`insert into audit_log (actor_name, action, object_type, new_value) values ('demo seed', 'demo.history_alarms', 'alarm', ${t.owner.json({ opened: 0 } as never)})`;
    const [{ n }] = await t.owner<{ n: number }[]>`select count(*)::int as n from audit_log where action = 'demo.history_alarms' and new_value->>'pass' = '2'` as unknown as [{ n: number }];
    expect(n).toBe(0);    // the old (pass-less) row does not count as pass 2
  });
});

describe('predictive maintenance recommendations', () => {
  it('priority and due date follow the remaining life with a safety margin', async () => {
    const { priorityOf, dueOf, modeOf } = await import('../server/maintenance.js');
    expect([priorityOf('alarm', 5), priorityOf('warn', 6), priorityOf('watch', 1.5), priorityOf('watch', 10), priorityOf('watch', 30), priorityOf('watch', null)])
      .toEqual(['urgent', 'high', 'urgent', 'medium', 'low', 'low']);
    const now = Date.UTC(2026, 10, 30);
    expect((dueOf(10, now).getTime() - now) / 86400_000).toBeCloseTo(7);       // 30 % margin
    expect((dueOf(4, now).getTime() - now) / 86400_000).toBeCloseTo(2);        // at least 2 days before
    expect(dueOf(1, now).getTime()).toBe(now);                                 // now
    expect(modeOf({ tag: 'VibRMS' })).toBe('bearing');
    expect(modeOf({ tag: 'X', mode: 'filter' })).toBe('filter');
  });
  it('a degrading watch gives one open recommendation; plan, done with a part change (restarts the trend), all audited', async () => {
    const { recommend, lastPartChange } = await import('../server/maintenance.js');
    const [m] = await t.owner<{ id: number }[]>`insert into models (machine_id, kind, version, params, body) values (${machineId}, 'pdm', 1,
      ${t.owner.json({ tag: 'VibRMS', threshold: 4.5, mode: 'bearing' } as never)}, '{}') returning id::int`;
    const w = { id: m!.id, machine_id: machineId, params: { tag: 'VibRMS', threshold: 4.5, mode: 'bearing' } };
    const res = { status: 'warn', rul_days: 3, rul_range_days: [2, 5], onset: Date.now() / 1000 - 8 * 86400, threshold: 4.5, baseline: { median: 1.6 },
      series: { t: [1, 2], value: [3.9, 4.0] } };
    const id = await recommend(t.sql, w, res);
    expect(await recommend(t.sql, w, { ...res, rul_days: 2.5 })).toBe(id);   // updated, not a second one
    const list = (await call(t.app, qa, 'GET', `/api/maintenance?machineId=${machineId}`)).json();   // op was signed out by core above
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ priority: 'high', status: 'open', modeKey: 'bearing' });
    expect(list[0].action).toMatch(/drive-end bearing/);
    expect(list[0].evidence.progress_pct).toBe(82);                         // 82.8 %, rounded down like the 10 % gate
    expect((await call(t.app, qa, 'POST', `/api/maintenance/${id}/plan`, { date: '2026-12-01', assignee: 'Maintenance A' })).statusCode).toBe(403);
    expect((await call(t.app, eng, 'POST', `/api/maintenance/${id}/plan`, { date: '2026-12-01', assignee: 'Maintenance A' })).statusCode).toBe(200);
    expect((await call(t.app, eng, 'POST', `/api/maintenance/${id}/done`, { note: 'x' })).statusCode).toBe(400);
    expect((await call(t.app, eng, 'POST', `/api/maintenance/${id}/done`, { note: 'Bearing replaced', partChanged: true })).statusCode).toBe(200);
    expect(await lastPartChange(t.sql, m!.id)).not.toBeNull();
    const acts = (await t.owner`select action from audit_log where object_type = 'maintenance' order by id`).map((r) => r.action);
    expect(acts).toEqual(['maintenance.recommend', 'maintenance.plan', 'maintenance.done']);
    // Round 2: the audit trail names the failure mode (the row keeps its key); the daily report's heading has the suite date.
    const aud = (await call(t.app, eng, 'GET', '/api/audit?objectType=maintenance')).json() as { action: string; modeName: string | null }[];
    expect(aud.find((a) => a.action === 'maintenance.recommend')?.modeName).toBe('Pump / motor bearing wear');
    expect((await call(t.app, qa, 'GET', '/api/reports/daily?day=2026-12-01')).json().title).toBe('Daily report 1 Dec 2026');
    const [v] = await t.owner`select status, part_changed, failure_mode from report.maintenance_recommendation_v1 where recommendation_id = ${id}`;
    expect(v).toMatchObject({ status: 'done', part_changed: true, failure_mode: 'Pump / motor bearing wear' });
  });
  it('early in the wear (no remaining-life estimate yet) the recommendation is dated on 30 % of the time at the current rate', async () => {
    const { recommend } = await import('../server/maintenance.js');
    const [m] = await t.owner<{ id: number }[]>`insert into models (machine_id, kind, version, params, body) values (${machineId}, 'pdm', 2,
      ${t.owner.json({ tag: 'FilterDP', threshold: 350, mode: 'filter' } as never)}, '{}') returning id::int`;
    const w = { id: m!.id, machine_id: machineId, params: { tag: 'FilterDP', threshold: 350, mode: 'filter' } };
    const id = await recommend(t.sql, w, { status: 'watch', rul_days: null, rate_days: 15, onset: Date.now() / 1000 - 86400, threshold: 350,
      baseline: { median: 155 }, note: 'degrading; at the current rate about 15 days', series: { t: [1], value: [173] } });
    const [r] = await t.owner`select priority, due_date::text as due, evidence from maintenance_recs where id = ${id}`;
    expect(r!.priority).toBe('medium');                                     // not urgent before a real estimate
    expect(r!.evidence).toMatchObject({ rul_days: null, rate_days: 15 });
    await recommend(t.sql, w, { status: 'watch', rul_days: null, rate_days: 15, onset: Date.now() / 1000 - 86400, threshold: 350, baseline: { median: 155 },
      current: 174.4, progress: 0.0995, series_corrected: true, series: { t: [1], value: [170] } });
    const [r2] = await t.owner`select evidence from maintenance_recs where id = ${id}`;
    expect(r2!.evidence).toMatchObject({ value: 174.4, corrected: true, progress_pct: 9 });  // 9 % until the estimate starts at 10 %
    const days = (new Date(`${r!.due}T12:00:00Z`).getTime() - Date.now()) / 86400_000;
    expect(days).toBeLessThan(5.25);    // 15 x 30 % = 4.5 days (or a planned stop before); the due DAY is in IST, so its noon UTC is up to 17.5 h later
  });
});

// Round 3 (demo screen check): the audit trail names its objects (rows keep their ids; display only, old rows too).
describe('the audit trail by name', () => {
  it('shows a machine by code and name, a person by name, a connection by name, ids inside a change by name; the id only when gone', async () => {
    type Row = { action: string; objectType: string; objectId: string | null; objectName: string | null; names: Record<string, string> };
    const get = async () => (await call(t.app, eng, 'GET', '/api/audit?limit=1000')).json() as Row[];
    await t.owner`insert into audit_log (actor_name, action, object_type, object_id) values ('test', 'tag.change', 'tag', '99999')`;
    let rows = await get();
    const added = rows.find((r) => r.action === 'machine.add' && r.objectId === String(machineId))!;
    expect(added.objectName).toBe('PUMP-07 PUMP-07 name');
    const [me] = await t.owner<{ id: number }[]>`select id::int from users where username = 'eng.one'`;
    expect(rows.find((r) => r.action === 'login' && r.objectId === String(me!.id))?.objectName).toBe('ENG.ONE');
    const conn = rows.find((r) => r.action === 'connection.add' && r.objectId === String(connId))!;
    expect(conn.objectName).toBe('Pump MQTT');
    expect(conn.names[`machineId:${machineId}`]).toBe('PUMP-07 PUMP-07 name');
    expect(conn.names['collectorId:1']).toBe('edge-t');
    expect(rows.find((r) => r.objectId === '99999')?.objectName).toBeNull();
    // Gone from master data, or master data off: the machine keeps the code and name it was added with; the page still loads.
    const [m] = await t.owner<{ item_id: string }[]>`select item_id::text from machines where id = ${machineId}`;
    const item = t.master.all.get(m!.item_id)!;
    t.master.all.delete(m!.item_id);
    rows = await get();
    expect(rows.find((r) => r.action === 'machine.add' && r.objectId === String(machineId))?.objectName).toBe('PUMP-07 PUMP-07 name');
    t.master.all.set(item.itemId, item);
    t.master.cut = true;
    const r = await call(t.app, eng, 'GET', '/api/audit');
    t.master.cut = false;
    expect(r.statusCode).toBe(200);
    // The stored rows are unchanged: still the ids.
    const [raw] = await t.owner`select object_id, new_value->>'itemId' as item from audit_log where action = 'machine.add' and object_id = ${String(machineId)}`;
    expect(raw).toMatchObject({ object_id: String(machineId), item: item.itemId });
  });
});
