import type { Sql } from './db.js';

// P-13: is a machine running at a given time? Alarms are raised and kept open only while it runs; the screens show
// "idle" otherwise.
//   - Its own run signal decides while it is fresh (a good value in the last 2 h): a tag with role 'run' (>= 0.5), else
//     'state' (1 = running), else 'speed' (> 0). A machine at rest may send zeros or nothing at all.
//   - A batch start or end newer than that value decides instead; with no fresh signal the machine runs while a batch
//     is open on it.
//   - A machine with neither a run signal nor any batch (an AHU, a water loop, a stability chamber) always runs.
export const FRESH_MS = 2 * 3600_000;
const PRIORITY = ['run', 'state', 'speed'] as const;
const isOn = (role: string, v: number) => (role === 'run' ? v >= 0.5 : role === 'state' ? Math.round(v) === 1 : v > 0);

export interface Activity {
  /** Running at time t (ms)? */
  at(t: number): boolean;
  /** The first moment in (after, t] at which the machine was not running (t when it is idle at t). */
  offFrom(after: number, t: number): number;
}

export function activityOf(signal: { t: number; on: boolean }[], batches: { s: number; e: number | null }[], hasSignal: boolean): Activity {
  const sig = [...signal].sort((a, b) => a.t - b.t);
  const bounds = batches.flatMap((b) => (b.e == null ? [b.s] : [b.s, b.e])).sort((a, b) => a - b);
  const lastBefore = <T,>(xs: T[], t: number, key: (x: T) => number) => {
    let lo = 0, hi = xs.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (key(xs[m]!) <= t) lo = m + 1; else hi = m; }
    return lo > 0 ? xs[lo - 1] : undefined;
  };
  const at = (t: number) => {
    const s = lastBefore(sig, t, (x) => x.t);
    const b = lastBefore(bounds, t, (x) => x);
    if (s && t - s.t < FRESH_MS && (b == null || s.t >= b)) return s.on;
    if (batches.length) return batches.some((x) => x.s <= t && (x.e == null || x.e > t));
    return !hasSignal;
  };
  const offFrom = (after: number, t: number) => {
    const points = [...sig.flatMap((x) => [x.t, x.t + FRESH_MS]), ...bounds].filter((p) => p > after && p <= t).sort((a, b) => a - b);
    return points.find((p) => !at(p)) ?? t;
  };
  return { at, offFrom };
}

/**
 * The activity of machines between `from` and `to` (ms). `since` (<= from) reaches further back for batches only, so an
 * alarm left open long ago ends when its machine stopped then. Machines not in the map always run.
 */
export async function machineActivity(sql: Sql, o: { from: number; to: number; since?: number; machineIds?: number[] }): Promise<Map<number, Activity>> {
  const only = () => (o.machineIds ? sql`and machine_id = any(${o.machineIds})` : sql``);
  const since = new Date(Math.min(o.since ?? o.from, o.from));
  const tags = await sql<{ id: number; machine_id: number; role: string }[]>`select id, machine_id::int, role from tags
    where active and machine_id is not null and data_type <> 'text' and role in ('run', 'state', 'speed') ${only()}`;
  // the signal of a machine: its tags of the first role it has (run, else state, else speed)
  const roleOf = new Map<number, string>();
  for (const r of PRIORITY) for (const t of tags) if (t.role === r && !roleOf.has(t.machine_id)) roleOf.set(t.machine_id, r);
  const used = tags.filter((t) => roleOf.get(t.machine_id) === t.role);
  const machineOf = new Map(used.map((t) => [t.id, t.machine_id]));
  const ids = used.map((t) => t.id);
  const from = new Date(o.from), to = new Date(o.to);
  const samples = ids.length ? await sql<{ tag_id: number; ts: Date; value: number }[]>`
    select tag_id, ts, value from samples where tag_id = any(${ids}) and ts > ${from} and ts <= ${to} and quality = 0 and value is not null
    union all
    select x.id, s.ts, s.value from unnest(${ids}::int[]) as x(id) cross join lateral (select ts, value from samples
      where tag_id = x.id and ts <= ${from} and ts > ${new Date(o.from - FRESH_MS)} and quality = 0 and value is not null
      order by ts desc limit 1) s` : [];
  const batches = await sql<{ machine_id: number; start_ts: Date; end_ts: Date | null }[]>`
    select machine_id::int, start_ts, end_ts from batches where start_ts <= ${to} and (end_ts is null or end_ts > ${since}) ${only()}
    union all
    select * from (select distinct on (machine_id) machine_id::int, start_ts, end_ts from batches
      where end_ts <= ${since} ${only()} order by machine_id, end_ts desc) b`;
  const out = new Map<number, Activity>();
  const machines = new Set([...roleOf.keys(), ...batches.map((b) => b.machine_id)]);
  for (const m of machines) {
    const role = roleOf.get(m) ?? '';
    out.set(m, activityOf(
      samples.filter((s) => machineOf.get(s.tag_id) === m).map((s) => ({ t: s.ts.getTime(), on: isOn(role, s.value) })),
      batches.filter((b) => b.machine_id === m).map((b) => ({ s: b.start_ts.getTime(), e: b.end_ts ? b.end_ts.getTime() : null })),
      roleOf.has(m)));
  }
  return out;
}
