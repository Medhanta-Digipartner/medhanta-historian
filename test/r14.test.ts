import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addEquipment, call, freshApp, login, person, type TestApp } from './helpers.js';
import { runAlarms } from '../server/jobs.js';
import { ingest } from '../server/routes/edge.js';
import { activityOf, FRESH_MS } from '../server/activity.js';

// P-13: alarms only while a machine runs (its run signal, else its batches); an idle machine shows "idle".
let t: TestApp;
let conn: number, sig: number;
const H = 3600_000, M = 60_000;

async function machine(code: string) {
  const item = addEquipment(t.master, code, 'Tablet press');
  const [m] = await t.owner<{ id: number }[]>`insert into machines (item_id) values (${item}) returning id::int`;
  return m!.id;
}
async function tag(machineId: number, name: string, role = '') {
  const [x] = await t.owner<{ id: number }[]>`insert into tags (name, connection_id, source_ref, machine_id, role)
    values (${name}, ${conn}, ${name}, ${machineId}, ${role}) returning id`;
  return x!.id;
}
/** Low limits: alert below 50, action below 45 (signed), no delay. */
async function lowLimits(tagId: number) {
  await t.owner`insert into tag_limits (tag_id, version, alert_lo, action_lo, delay_s, signature_id) values (${tagId}, 1, 50, 45, 0, ${sig})`;
}
const series = (tagId: number, from: number, to: number, step: number, v: (ms: number) => number) => {
  const rows: [number, number, number, null, 0, null][] = [];
  for (let ms = from; ms <= to; ms += step) rows.push([tagId, ms, v(ms), null, 0, null]);
  return rows;
};
const alarmsOf = (tagId: number) => t.owner<{ level: string; start_ts: Date; end_ts: Date | null }[]>`
  select level, start_ts, end_ts from alarms where tag_id = ${tagId} order by start_ts, level`;

beforeAll(async () => {
  t = await freshApp();
  const [u] = await t.owner<{ id: number }[]>`insert into users (employee_id, username, full_name) values (${randomUUID()}, 'qa.r14', 'QA R14') returning id::int`;
  const [s] = await t.owner<{ id: number }[]>`insert into signatures (user_id, signer_name, meaning, object_type, object_id, reason, content_hash)
    values (${u!.id}, 'QA R14', 'Approved tag limits', 'tag', '0', 'test', 'x') returning id::int`;
  sig = s!.id;
  const [c] = await t.owner<{ id: number }[]>`insert into collectors (name, key_hash) values ('edge-r14', 'x') returning id::int`;
  const [k] = await t.owner<{ id: number }[]>`insert into connections (collector_id, name, kind, endpoint) values (${c!.id}, 'R14', 'opcua', 'opc.tcp://x') returning id::int`;
  conn = k!.id;
});
afterAll(async () => { await t?.close(); });

describe('P-13 machine activity', () => {
  it('a fresh run signal decides; a newer batch start or end decides instead; else the open batch; no signal and no batch = runs', () => {
    const b = [{ s: 10 * H, e: 12 * H }];
    const a = activityOf([{ t: 9 * H, on: false }, { t: 11 * H, on: true }, { t: 11.5 * H, on: false }], b, true);
    expect(a.at(9.5 * H)).toBe(false);                     // signal says stopped, no batch yet
    expect(a.at(10.2 * H)).toBe(true);                     // batch start is newer than the stopped value
    expect(a.at(11.6 * H)).toBe(false);                    // stopped inside the batch: the machine's own signal wins
    expect(a.at(12.5 * H)).toBe(false);                    // batch ended
    expect(a.offFrom(11 * H, 13 * H)).toBe(11.5 * H);
    // a running value goes stale after FRESH_MS: then the batch decides (none open = idle)
    const s = activityOf([{ t: 20 * H, on: true }], [], true);
    expect(s.at(20 * H + FRESH_MS - 1)).toBe(true);
    expect(s.at(20 * H + FRESH_MS)).toBe(false);
    expect(s.offFrom(20 * H, 30 * H)).toBe(20 * H + FRESH_MS);
    // batches only (no run signal): runs while a batch is open
    const bo = activityOf([], [{ s: 1 * H, e: null }], false);
    expect([bo.at(0.5 * H), bo.at(5 * H)]).toEqual([false, true]);
    // neither (an AHU, a water loop): always runs
    expect(activityOf([], [], false).at(1)).toBe(true);
  });
});

describe('P-13 alarms only while the machine runs', () => {
  it('0 readings while idle: no alarm; the alarm of the batch ends when the batch ended', async () => {
    const m = await machine('EQ-TPR-91');
    const speed = await tag(m, 'EQ-TPR-91.TurretSpeed', 'speed');
    const hard = await tag(m, 'EQ-TPR-91.Hardness');
    await lowLimits(hard);
    const now = Date.now(), start = now - 4 * H, end = now - 3 * H;
    await t.owner`insert into batches (machine_id, batch_no, start_ts, end_ts, source) values (${m}, 'R14-A', ${new Date(start)}, ${new Date(end)}, 'truebatch')`;
    await ingest(t.sql, null, [
      ...series(speed, start, end - M, M, () => 32),
      ...series(hard, start, end - M, M, (ms) => (ms < start + 30 * M ? 60 : 47)),   // below the alert limit from +30 min to the end
      ...series(speed, end, now, 10 * M, () => 0),                                      // at rest: zeros every 10 min
      ...series(hard, end, now, 10 * M, () => 0),
    ]);
    await runAlarms(t.sql, now, { tags: [hard], fromMs: start - M });
    const a = await alarmsOf(hard);
    expect(a.map((x) => x.level)).toEqual(['alert']);                                   // no action alarm from the zeros
    expect(a[0]!.start_ts.getTime()).toBe(start + 30 * M);
    expect(a[0]!.end_ts?.getTime()).toBe(end);                                          // ended when the batch ended
    // the live screen: idle
    person('op.r14', ['historian.data.read']);
    const op = (await login(t.app, 'op.r14')).cookie;
    expect((await call(t.app, op, 'GET', `/api/machines/${m}/live`)).json().running).toBe(false);
  });

  it('no readings while idle: an alarm left open ends when the batch ended; a running machine keeps it', async () => {
    const m = await machine('EQ-FBD-91');
    const lod = await tag(m, 'EQ-FBD-91.Temp');
    await lowLimits(lod);
    const now = Date.now(), start = now - 5 * H;
    await t.owner`insert into batches (machine_id, batch_no, start_ts, end_ts, source) values (${m}, 'R14-B', ${new Date(start)}, null, 'truebatch')`;
    await ingest(t.sql, null, series(lod, start, start + 60 * M, M, (ms) => (ms < start + 20 * M ? 60 : 40)));
    await runAlarms(t.sql, start + 60 * M, { tags: [lod], fromMs: start - M });
    expect((await alarmsOf(lod)).map((x) => [x.level, x.end_ts])).toEqual([['action', null], ['alert', null]]);
    // the batch is still open, no readings for hours: the machine counts as running, the alarms stay open
    await runAlarms(t.sql, now);
    expect((await alarmsOf(lod)).every((x) => x.end_ts == null)).toBe(true);
    // the batch ends; the machine sends nothing more: both alarms end at the batch end
    const end = now - 2 * H;
    await t.owner`update batches set end_ts = ${new Date(end)} where machine_id = ${m}`;
    await runAlarms(t.sql, now);
    expect((await alarmsOf(lod)).map((x) => x.end_ts?.getTime())).toEqual([end, end]);
  });

  it('a machine with no run signal and no batches (a room, a utility) keeps alarming at any time', async () => {
    const m = await machine('UT-AHU-91');
    const dp = await tag(m, 'UT-AHU-91.RoomDP');
    await lowLimits(dp);
    const now = Date.now();
    await ingest(t.sql, null, series(dp, now - 30 * M, now - M, M, () => 10));
    await runAlarms(t.sql, now, { tags: [dp], fromMs: now - 31 * M });
    expect((await alarmsOf(dp)).map((x) => [x.level, x.end_ts])).toEqual([['action', null], ['alert', null]]);
  });
});
