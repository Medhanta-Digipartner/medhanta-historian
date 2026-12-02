import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addEquipment, call, freshApp, login, person, sign, type TestApp } from './helpers.js';
import { runRollups } from '../server/jobs.js';
import { ingest } from '../server/routes/edge.js';

// Historian upgrade phase 1: A2 interpolated/aggregated queries, A5 alarm-management analytics, A3 SPC charts,
// B asset model + signed derived tags. All self-contained (no cross-product read/write).

let t: TestApp;
let eng: string, qa: string;
let machineId: number, connId: number;
let tagA: number, tagB: number, tagC: number;
const minute = 60_000;
const base = Math.floor((Date.now() - 40 * minute) / (10 * minute)) * 10 * minute;   // a 10-minute boundary 40-50 min ago (query rows start on round boundaries)
const seed = (id: number, vals: number[], step = minute) =>
  ingest(t.sql, null, vals.map((v, i) => [id, base + i * step, v, null, 0, null] as [number, number, number | null, string | null, 0 | 1 | 2, number | null]));

beforeAll(async () => {
  t = await freshApp();
  person('eng.one', ['historian.data.read', 'historian.connection.edit', 'historian.tag.edit']);
  person('qa.one', ['historian.data.read', 'historian.limit.sign']);
  eng = (await login(t.app, 'eng.one')).cookie;
  qa = (await login(t.app, 'qa.one')).cookie;
  const item = addEquipment(t.master, 'PRESS-09', 'Tablet press');
  machineId = (await call(t.app, eng, 'POST', '/api/machines', { itemId: item })).json().id;
  await call(t.app, eng, 'POST', '/api/collectors', { name: 'edge-p1' });
  connId = (await call(t.app, eng, 'POST', '/api/connections', { collectorId: 1, name: 'MQTT', kind: 'mqtt', endpoint: '127.0.0.1:1883', machineId })).json().id;
  const imp = (await call(t.app, eng, 'POST', '/api/tags/import', { connectionId: connId, items: [
    { ref: 'p/A', name: 'Force', unit: 'kN' }, { ref: 'p/B', name: 'Drift', unit: 'kN' }, { ref: 'p/C', name: 'Weight', unit: 'mg' }] })).json();
  [tagA, tagB, tagC] = imp.tags.map((x: { id: number }) => x.id);
  await seed(tagA, [10, 12, 11, 13, 10, 11, 12, 11, 10, 12]);        // 10 one-minute points
  await seed(tagB, [0, 0, 0, 1, 2, 3, 4, 5]);                        // a drift for CUSUM
  await seed(tagC, [10, 12, 11, 13, 14, 11, 10, 12, 13, 14, 9, 11, 10, 12, 13, 12, 13, 11, 14, 10, 10, 11, 12, 13, 9]);  // 5 subgroups of 5
  await runRollups(t.sql);
});
afterAll(async () => { await t?.close(); });

describe('A2 arbitrary-interval queries', () => {
  const q = (params: Record<string, string | number>) =>
    call(t.app, eng, 'GET', `/api/query?${new URLSearchParams(Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]))).toString()}`);
  const from = new Date(base).toISOString(), to = new Date(base + 10 * minute).toISOString();

  it('aggregates min/max/avg/first/last/count over a step, from raw and from rollups alike', async () => {
    for (const source of ['raw', '1m']) {
      const got: Record<string, number | null> = {};
      for (const agg of ['avg', 'min', 'max', 'first', 'last', 'count']) {
        const r = (await q({ tags: tagA, from, to, step: 600, agg, source })).json();
        got[agg] = r.series[0].points[0].v;
      }
      expect(got).toMatchObject({ avg: 11.2, min: 10, max: 13, first: 10, last: 12, count: 10 });
    }
  });

  it('interpolates linearly between good values and labels the cells', async () => {
    const r = (await q({ tags: tagA, from, to: new Date(base + minute).toISOString(), step: 30, agg: 'interpolated' })).json();
    const pts = r.series[0].points;
    expect(pts[0].v).toBeCloseTo(10, 6);     // on the first value
    expect(pts[1].v).toBeCloseTo(11, 6);     // halfway to 12
    expect(pts.every((p: { uncertain?: boolean }) => !p.uncertain)).toBe(true);
  });

  it('refuses a step shorter than the range would allow too many buckets', async () => {
    const r = await q({ tags: tagA, from, to: new Date(base + 400 * 86400_000).toISOString(), step: 1, agg: 'avg' });
    expect(r.statusCode).toBe(400);
  });

  it('exports CSV', async () => {
    const r = await q({ tags: tagA, from, to, step: 600, agg: 'avg', format: 'csv' });
    expect(r.headers['content-type']).toMatch(/text\/csv/);
    expect(r.body.split('\n')[0]).toMatch(/time_plant.*Force \(avg\)/);
    expect(r.body.split('\n')[1]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d0:00\+05:30,\d+,11\.20$/);   // IST with offset, display precision
  });
});

describe('A3 SPC charts', () => {
  it('I-MR limits match the ported engine', async () => {
    const r = (await call(t.app, eng, 'GET', `/api/spc?tagId=${tagA}&from=${new Date(base).toISOString()}&to=${new Date(base + 10 * minute).toISOString()}&chart=imr&source=1m`)).json();
    expect(r.mean).toBeCloseTo(11.2, 6);
    expect(r.ucl).toBeCloseTo(11.2 + 3 * ((14 / 9) / 1.128), 4);
    expect(r.points.length).toBe(10);
  });

  it('Xbar-R over 5 subgroups of 5', async () => {
    const r = (await call(t.app, eng, 'GET', `/api/spc?tagId=${tagC}&from=${new Date(base).toISOString()}&to=${new Date(base + 25 * minute).toISOString()}&chart=xbar&source=1m&n=5`)).json();
    expect(r.k).toBe(5);
    expect(r.grandMean).toBeCloseTo(11.6, 6);
    expect(r.rBar).toBeCloseTo(4, 6);
    expect(r.xUcl).toBeCloseTo(11.6 + 0.577 * 4, 4);
  });

  it('CUSUM flags the drift (same definition as the worker)', async () => {
    const r = (await call(t.app, eng, 'GET', `/api/spc?tagId=${tagB}&from=${new Date(base).toISOString()}&to=${new Date(base + 8 * minute).toISOString()}&chart=cusum&source=1m&target=0&k=0.5&h=3`)).json();
    expect(r.firstOoc).toBe(5);
    expect(r.cPlus[r.cPlus.length - 1]).toBeCloseTo(12.5, 6);
  });
});

describe('A5 alarm-management analytics', () => {
  const from = new Date(Date.now() - 3600_000).toISOString(), to = new Date(Date.now() + 1000).toISOString();
  beforeAll(async () => {
    // 12 alarms on tagA within one 10-minute window (a flood), plus a stale open unacked alarm from 30 h ago.
    const w = Date.now() - 45 * minute;
    const rows: unknown[] = [];
    for (let i = 0; i < 12; i++) rows.push([tagA, 1, 'alert', 'hi', 13, new Date(w + i * 20_000), new Date(w + i * 20_000 + 10_000), 14]);
    rows.push([tagB, 1, 'action', 'hi', 5, new Date(Date.now() - 30 * 3600_000), null, 9]);   // stale, open, unacked
    for (const r of rows as [number, number, string, string, number, Date, Date | null, number][]) {
      await t.owner`insert into alarms (tag_id, limit_version, level, direction, limit_value, start_ts, end_ts, worst)
        values (${r[0]}, ${r[1]}, ${r[2]}, ${r[3]}, ${r[4]}, ${r[5]}, ${r[6]}, ${r[7]})`;
    }
  });

  it('reports rate, flood windows, bad actors and stale alarms', async () => {
    const r = (await call(t.app, eng, 'GET', `/api/alarm-analytics?from=${from}&to=${to}&staleHours=24`)).json();
    expect(r.summary.total).toBeGreaterThanOrEqual(12);
    expect(r.summary.floodWindows).toBeGreaterThanOrEqual(1);          // > 10 in a 10-min window
    expect(r.floods[0].count).toBeGreaterThan(10);
    expect(r.badActors[0].tagId).toBe(tagA);                            // the 80/20 top actor
    expect(r.badActors[0].count).toBeGreaterThanOrEqual(12);
    expect(r.stale.some((s: { tag: string }) => s.tag === 'PRESS-09.Drift')).toBe(true);
  });

  it('groups bad actors by area once an asset model exists', async () => {
    const site = (await call(t.app, eng, 'POST', '/api/assets', { kind: 'site', label: 'Plant 1' })).json().id;
    const area = (await call(t.app, eng, 'POST', '/api/assets', { kind: 'area', parentId: site, label: 'Compression' })).json().id;
    await call(t.app, eng, 'POST', '/api/assets', { kind: 'machine', parentId: area, machineId });
    const r = (await call(t.app, eng, 'GET', `/api/alarm-analytics?from=${from}&to=${to}`)).json();
    expect(r.badActors.find((b: { tagId: number }) => b.tagId === tagA).area).toBe('Compression');
  });
});

describe('B asset model + derived tags', () => {
  it('builds a tree, refuses a bad placement, counts tags under a machine', async () => {
    const tree = (await call(t.app, eng, 'GET', '/api/assets')).json();
    const machineNode = tree.find((n: { kind: string }) => n.kind === 'machine');
    expect(machineNode.machine.code).toBe('PRESS-09');
    expect(machineNode.tags).toBeGreaterThanOrEqual(3);
    // an area cannot sit under a machine
    const bad = await call(t.app, eng, 'POST', '/api/assets', { kind: 'area', parentId: machineNode.id, label: 'nope' });
    expect(bad.statusCode).toBe(400);
  });

  it('creates a derived tag with a version, and signs GMP-bearing formula changes', async () => {
    const d = (await call(t.app, eng, 'POST', '/api/derived', { name: 'PRESS-09.ForceX2', expression: '[PRESS-09.Force] * 2', unit: 'kN', machineId })).json();
    expect(d.id).toBeGreaterThan(0);
    let vers = (await call(t.app, eng, 'GET', `/api/derived/${d.id}/versions`)).json();
    expect(vers[0].version).toBe(1);

    // not GMP-bearing yet: a plain formula change is allowed
    expect((await call(t.app, eng, 'PATCH', `/api/tags/${d.id}`, { expression: '[PRESS-09.Force] * 3', reason: 'tune' })).statusCode).toBe(200);
    // mark it a CPP: now the formula is GMP-bearing
    expect((await call(t.app, eng, 'PATCH', `/api/tags/${d.id}`, { cpp: true, reason: 'cpp' })).statusCode).toBe(200);
    const refused = await call(t.app, eng, 'PATCH', `/api/tags/${d.id}`, { expression: '[PRESS-09.Force] * 4', reason: 'tune' });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().problems[0]).toMatch(/signature/i);

    // signed formula change goes through and records a new version with the signature
    const s = await sign(t.app, qa, 'derived.formula', { tagId: d.id, expression: '[PRESS-09.Force] * 5' }, 'qa.one');
    expect(s.location).toMatch(/^\/#signed=/);
    vers = (await call(t.app, eng, 'GET', `/api/derived/${d.id}/versions`)).json();
    expect(vers[0].version).toBe(2);
    expect(vers[0].signatureId).toBeGreaterThan(0);
    const [tag] = await t.owner`select expression from tags where id = ${d.id}`;
    expect(tag!.expression).toBe('[PRESS-09.Force] * 5');
  });
});
