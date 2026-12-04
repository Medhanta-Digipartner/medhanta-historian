import type { Sql } from './db.js';

// Data for the ML worker: a machine's numeric tags as evenly spaced means from the 1-minute rollups.
// The worker gets short names (the part after the machine prefix), as its rules use them (e.g. log of particle counts).

export interface MachineData {
  t: number[];
  tags: Record<string, (number | null)[]>;
  running: (number | null)[] | null;
  names: Record<string, number>;            // short name -> tag id
}

const EXCLUDE_ROLES = new Set(['run', 'good_count', 'reject_count', 'batch_id', 'product', 'state']);
export const shortName = (n: string) => n.slice(n.lastIndexOf('.') + 1);

export async function machineTags(sql: Sql, machineId: number) {
  return sql<{ id: number; name: string; role: string; kind: string; unit: string }[]>`
    select id, name, role, kind, unit from tags where machine_id = ${machineId} and active and data_type <> 'text' order by name`;
}

const HOLD_S = 6 * 3600;
/** Fills gaps of a state series with the last known value (at most HOLD_S seconds old). */
export function holdLast(t: number[], v: (number | null)[], before: { t: number; v: number | null } | null = null, holdS = HOLD_S): (number | null)[] {
  let last = before;
  return t.map((x, i) => {
    if (v[i] != null) { last = { t: x, v: v[i]! }; return v[i]!; }
    return last && last.v != null && x - last.t <= holdS ? last.v : null;
  });
}

/** Evenly spaced means (step seconds) of the machine's analysis tags plus its running flag (role 'run'). */
export async function machineData(sql: Sql, machineId: number, from: Date, to: Date, stepS = 300, only?: string[]): Promise<MachineData> {
  const all = await machineTags(sql, machineId);
  const runTag = all.find((t) => t.role === 'run');
  const use = all.filter((t) => !EXCLUDE_ROLES.has(t.role) && t.kind === 'source' && (!only || only.includes(shortName(t.name))));
  const ids = [...use.map((t) => t.id), ...(runTag ? [runTag.id] : [])];
  const rows = await sql<{ tag_id: number; b: number; v: number | null }[]>`
    select tag_id, extract(epoch from date_bin(make_interval(secs => ${stepS}), bucket, '2000-01-01'::timestamptz))::float8 as b,
      sum(avg * n) / nullif(sum(n), 0) as v
    from rollup_1m where tag_id = any(${ids}) and bucket >= ${from} and bucket < ${to} and n > 0
    group by 1, 2 order by 2`;
  const times = [...new Set(rows.map((r) => r.b))].sort((a, b) => a - b);
  const idx = new Map(times.map((t, i) => [t, i]));
  const col = (id: number) => {
    const a: (number | null)[] = new Array(times.length).fill(null);
    for (const r of rows) if (r.tag_id === id) a[idx.get(r.b)!] = r.v;
    return a;
  };
  const tags: Record<string, (number | null)[]> = {};
  const names: Record<string, number> = {};
  for (const t of use) { tags[shortName(t.name)] = col(t.id); names[shortName(t.name)] = t.id; }
  let running: (number | null)[] | null = null;
  if (runTag) {
    // An on/off flag is stored when it changes (and as a keep-alive), not every minute: it holds its last state until
    // the next value (at most 6 h, else unknown), so the windows in between count as running or stopped.
    const [before] = await sql<{ value: number | null; ts: Date }[]>`select value, ts from samples where tag_id = ${runTag.id} and quality = 0
      and ts < ${from} and ts > ${new Date(from.getTime() - HOLD_S * 1000)} order by ts desc limit 1`;
    running = holdLast(times, col(runTag.id), before ? { t: before.ts.getTime() / 1000, v: before.value } : null).map((v) => (v == null ? null : v >= 0.5 ? 1 : 0));
  }
  return { t: times, tags, running, names };
}

/** Events for the importance ranking: alarms of the machine and its stops (run 1 -> 0). */
export async function machineEvents(sql: Sql, machineId: number, from: Date, to: Date) {
  const alarms = await sql<{ start: number; end: number | null }[]>`
    select extract(epoch from a.start_ts)::float8 as start, extract(epoch from a.end_ts)::float8 as end
    from alarms a join tags t on t.id = a.tag_id where t.machine_id = ${machineId} and a.start_ts between ${from} and ${to}`;
  const stops = await sql<{ start: number; end: number | null }[]>`
    with r as (select s.ts, s.value, lag(s.value) over (order by s.ts) as prev from samples s join tags t on t.id = s.tag_id
               where t.machine_id = ${machineId} and t.role = 'run' and s.ts between ${from} and ${to} and s.quality = 0),
    e as (select ts, value, prev, lead(ts) over (order by ts) as nxt from r where value is distinct from prev)
    select extract(epoch from ts)::float8 as start, extract(epoch from nxt)::float8 as end from e where value = 0 and prev = 1`;
  return [...alarms.map((a) => ({ ...a, kind: 'alarm' })), ...stops.map((s) => ({ ...s, kind: 'stop' }))];
}
