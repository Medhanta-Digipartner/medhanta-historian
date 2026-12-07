import type { Sql } from './db.js';
import { evaluate, inputs, parse, windows, winKey, type Node } from '../shared/expr.js';
import { ingest } from './routes/edge.js';
import { machineActivity, type Activity } from './activity.js';

// Background jobs inside the app process (one app instance per installation):
//   rollups (30 s), alarms (10 s), calculated tags (5 s tick, each tag at its own scan rate; and once over the
//   inputs' past when the tag is new), batches from a
//   batch-id tag (30 s), partitions (hourly) and retention (daily). Each job is safe to run again after a restart.

export interface Jobs { stop(): void; runOnce(): Promise<void> }

// ------------------------------------------------------------------------------------------- rollups
/** Recomputes the 1-minute and 1-hour rollups of hours whose raw data changed. Good values only; bad ones counted. */
export async function runRollups(sql: Sql, maxHours = 500): Promise<number> {
  const claimed = await sql<{ tag_id: number; hour: Date }[]>`
    delete from rollup_dirty where (tag_id, hour) in (select tag_id, hour from rollup_dirty order by hour limit ${maxHours})
    returning tag_id, hour`;
  if (!claimed.length) return 0;
  const tagIds = claimed.map((c) => c.tag_id);
  const hours = claimed.map((c) => c.hour.toISOString());
  await sql.begin(async (tx) => {
    await tx`
      with d as (select * from unnest(${tagIds}::int[], ${hours}::timestamptz[]) as d(tag_id, hour))
      delete from rollup_1m r using d where r.tag_id = d.tag_id and r.bucket >= d.hour and r.bucket < d.hour + interval '1 hour'`;
    await tx`
      with d as (select * from unnest(${tagIds}::int[], ${hours}::timestamptz[]) as d(tag_id, hour))
      insert into rollup_1m (tag_id, bucket, n, avg, min, max, first, last, bad_n)
      select s.tag_id, date_trunc('minute', s.ts), count(*) filter (where s.quality = 0 and s.value is not null),
        avg(s.value) filter (where s.quality = 0), min(s.value) filter (where s.quality = 0), max(s.value) filter (where s.quality = 0),
        (array_agg(s.value order by s.ts) filter (where s.quality = 0 and s.value is not null))[1],
        (array_agg(s.value order by s.ts desc) filter (where s.quality = 0 and s.value is not null))[1],
        count(*) filter (where s.quality <> 0)
      from samples s join d on s.tag_id = d.tag_id and s.ts >= d.hour and s.ts < d.hour + interval '1 hour'
      group by 1, 2`;
    await tx`
      with d as (select * from unnest(${tagIds}::int[], ${hours}::timestamptz[]) as d(tag_id, hour))
      insert into rollup_1h (tag_id, bucket, n, avg, min, max, first, last, bad_n)
      select r.tag_id, d.hour, sum(r.n), sum(r.avg * r.n) / nullif(sum(r.n), 0), min(r.min), max(r.max),
        (array_agg(r.first order by r.bucket) filter (where r.first is not null))[1],
        (array_agg(r.last order by r.bucket desc) filter (where r.last is not null))[1], sum(r.bad_n)
      from rollup_1m r join d on r.tag_id = d.tag_id and r.bucket >= d.hour and r.bucket < d.hour + interval '1 hour'
      group by r.tag_id, d.hour
      on conflict (tag_id, bucket) do update set n = excluded.n, avg = excluded.avg, min = excluded.min, max = excluded.max,
        first = excluded.first, last = excluded.last, bad_n = excluded.bad_n`;
    // An hour with no rows left (cannot happen with append-only raw, but keep the rollup honest).
  });
  return claimed.length;
}

// ------------------------------------------------------------------------------------------- alarms
interface LimitRow { tag_id: number; machine_id: number | null; version: number; alert_lo: number | null; alert_hi: number | null; action_lo: number | null; action_hi: number | null; delay_s: number }
const cursors = new Map<number, number>();   // tag id -> last evaluated sample time (ms)


/**
 * Opens an alarm when a good value stays beyond a limit for the tag's delay; closes it when good values are back
 * inside the limit by a small margin (1 % of the limit) for at least the same delay (min 60 s): standard alarm
 * hysteresis, so a noisy signal near its limit gives one alarm, not hundreds. The alarm ends when the value first went
 * back inside. Bad or uncertain values change nothing (a lost signal is a gap, not an excursion).
 * Only while the machine runs (P-13, server/activity.ts): an idle machine raises nothing, and an open alarm ends when its
 * machine stopped.
 * `history`: evaluate these tags from this time (a back-fill), without touching the running cursors.
 */
export async function runAlarms(sql: Sql, now = Date.now(), history?: { tags: number[]; fromMs: number }): Promise<number> {
  const limits = await sql<LimitRow[]>`select l.tag_id, t.machine_id::int, l.version, l.alert_lo, l.alert_hi, l.action_lo, l.action_hi, l.delay_s
    from signed_limits l join tags t on t.id = l.tag_id where t.active ${history ? sql`and l.tag_id = any(${history.tags})` : sql``}`;
  if (!limits.length) return 0;
  let changes = 0;
  type Open = { id: number; start_ts: Date; worst: number };
  const lookOf = (l: LimitRow) => Math.min(history ? history.fromMs : cursors.get(l.tag_id) ?? now - 3600_000, now) - (Math.max(l.delay_s, 60) + 60) * 1000;
  // P-13: alarms only while the machine runs (server/activity.ts); an open alarm ends when its machine stops.
  const open = await sql<{ id: number; tag_id: number; start_ts: Date }[]>`select id::int, tag_id, start_ts from alarms
    where end_ts is null and tag_id = any(${limits.map((l) => l.tag_id)})`;
  const from = Math.min(...limits.map(lookOf));
  const activity = await machineActivity(sql, { from, to: now, since: Math.min(from, ...open.map((a) => a.start_ts.getTime())) });
  // ends an open alarm at the first moment in (after, upTo] its machine was not running (at its start if it never ran)
  const stopAt = async (id: number, start: Date, act: Activity, after: number, upTo = now) => {
    const end = act.at(start.getTime()) ? Math.max(act.offFrom(after, upTo), start.getTime()) : start.getTime();
    const r = await sql`update alarms set end_ts = ${new Date(end)} where id = ${id} and end_ts is null`;
    changes += r.count;
  };
  for (const l of limits) {
    const hold = Math.max(l.delay_s, 60);
    const look = new Date(lookOf(l));
    const act = l.machine_id == null ? undefined : activity.get(l.machine_id);
    const runs = (t: number) => !act || act.at(t);
    const rows = await sql<{ ts: Date; value: number }[]>`select ts, value from samples
      where tag_id = ${l.tag_id} and ts > ${look} and ts <= ${new Date(now)} and quality = 0 and value is not null order by ts`;
    if (!rows.length) {
      // no readings (a machine at rest may send none): its open alarms end when it stopped
      if (act && !act.at(now)) for (const a of open.filter((x) => x.tag_id === l.tag_id)) await stopAt(a.id, a.start_ts, act, a.start_ts.getTime());
      continue;
    }
    for (const [level, direction, lim] of [['action', 'hi', l.action_hi], ['action', 'lo', l.action_lo], ['alert', 'hi', l.alert_hi], ['alert', 'lo', l.alert_lo]] as const) {
      if (lim == null) continue;
      const margin = Math.max(Math.abs(lim) * 0.01, 1e-9);
      const beyond = (v: number) => (direction === 'hi' ? v > lim : v < lim);
      const backIn = (v: number) => (direction === 'hi' ? v < lim - margin : v > lim + margin);
      const worse = (a: number, b: number) => (direction === 'hi' ? Math.max(a, b) : Math.min(a, b));
      // the latest alarm of this kind that touches the window: rows up to its start (open) or its end (closed) are done
      const [o] = await sql<(Open & { end_ts: Date | null })[]>`select id::int, start_ts, end_ts, worst from alarms where tag_id = ${l.tag_id}
        and level = ${level} and direction = ${direction} and (end_ts is null or end_ts > ${look})
        ${history ? sql`and start_ts < ${new Date(history.fromMs)}` : sql``} order by start_ts desc limit 1`;
      let cur: Open | null = o && !o.end_ts ? o : null;
      let doneUntil = o ? (o.end_ts ?? o.start_ts) : null;
      let breach: { start: Date; worst: number } | null = null;
      let inside: Date | null = null;
      let ran = (doneUntil ?? look).getTime();   // the last running moment looked at
      for (const r of rows) {
        if (doneUntil && r.ts <= doneUntil) continue;
        if (!runs(r.ts.getTime())) {
          // an idle machine raises nothing (a 0 at rest is no excursion); an open alarm ends when the machine stopped
          breach = null;
          inside = null;
          if (cur) { await stopAt(cur.id, cur.start_ts, act!, ran, r.ts.getTime()); cur = null; }
          continue;
        }
        ran = r.ts.getTime();
        if (beyond(r.value)) {
          inside = null;
          if (cur) {
            if (worse(cur.worst, r.value) !== cur.worst) { cur.worst = worse(cur.worst, r.value); await sql`update alarms set worst = ${cur.worst} where id = ${cur.id}`; }
            continue;
          }
          breach = breach ? { start: breach.start, worst: worse(breach.worst, r.value) } : { start: r.ts, worst: r.value };
          if ((r.ts.getTime() - breach.start.getTime()) / 1000 >= l.delay_s) {
            const [a] = await sql<{ id: number }[]>`insert into alarms (tag_id, limit_version, level, direction, limit_value, start_ts, worst)
              values (${l.tag_id}, ${l.version}, ${level}, ${direction}, ${lim}, ${breach.start}, ${breach.worst})
              on conflict (tag_id, level, direction, start_ts) do nothing returning id::int`;
            // already there (a second pass over the same data, e.g. history and live): follow it, or skip to its end
            const [row] = a ? [{ ...a, end_ts: null as Date | null }] : await sql<{ id: number; end_ts: Date | null }[]>`select id::int, end_ts from alarms
              where tag_id = ${l.tag_id} and level = ${level} and direction = ${direction} and start_ts = ${breach.start}`;
            cur = row && !row.end_ts ? { id: row.id, start_ts: breach.start, worst: breach.worst } : null;
            if (row?.end_ts) doneUntil = row.end_ts;
            if (a) changes++;
            breach = null;
          }
        } else {
          breach = null;
          if (!cur) continue;
          if (!backIn(r.value)) { inside = null; continue; }
          inside ??= r.ts;
          if ((r.ts.getTime() - inside.getTime()) / 1000 >= hold) {
            await sql`update alarms set end_ts = ${inside} where id = ${cur.id} and end_ts is null`;
            cur = null;
            inside = null;
            changes++;
          }
        }
      }
      if (cur && act && !act.at(now)) await stopAt(cur.id, cur.start_ts, act, ran);
    }
    if (!history) cursors.set(l.tag_id, Math.max(rows[rows.length - 1]!.ts.getTime() - (hold + 60) * 1000, cursors.get(l.tag_id) ?? 0));
  }
  return changes;
}

// ------------------------------------------------------------------------------------------- calculated tags
interface CalcTag { id: number; name: string; expression: string; scan_ms: number; ast?: Node; uses?: string[] }
const calcCache = new Map<number, CalcTag & { expression: string }>();
const lastCalc = new Map<number, number>();

/** Evaluates each due calculated tag at `now` from the latest good-enough inputs; stores it like a raw value. */
export async function runCalcTags(sql: Sql, now = Date.now()): Promise<number> {
  const tags = await sql<CalcTag[]>`select id, name, expression, scan_ms from tags where kind = 'calc' and active`;
  const out: [number, number, number | null, string | null, 0 | 1 | 2, number | null][] = [];
  for (const t of tags) {
    if (now - (lastCalc.get(t.id) ?? 0) < t.scan_ms) continue;
    let c = calcCache.get(t.id);
    if (!c || c.expression !== t.expression) {
      try {
        const ast = parse(t.expression);
        c = { ...t, ast, uses: [...inputs(ast)] };
        calcCache.set(t.id, c);
      } catch { continue; }
    }
    const ts = Math.floor(now / t.scan_ms) * t.scan_ms;
    lastCalc.set(t.id, now);
    // Latest value of each input (within a day). A machine value is stored when it changes (deadband, or an OPC UA
    // subscription that reports changes only), so an old value from a CONNECTED source still holds and is good; it is
    // uncertain only when its connection is not connected (or, for an input without a connection, older than 3 scans).
    const pts = await sql<{ name: string; value: number | null; quality: number; scan_ms: number; ts: Date; conn: string | null; has_conn: boolean }[]>`
      select t.name, s.value, s.quality, t.scan_ms, s.ts, cs.state as conn, t.connection_id is not null as has_conn from tags t
      join lateral (select value, quality, ts from samples where tag_id = t.id and ts <= ${new Date(ts)} and ts > ${new Date(ts - 86400_000)}
                    order by ts desc limit 1) s on true
      left join connection_status cs on cs.connection_id = t.connection_id
      where t.name = any(${c.uses!})`;
    let quality: 0 | 1 | 2 = 0;
    const point = new Map<string, number | null>();
    for (const p of pts) {
      const old = ts - p.ts.getTime() > Math.max(3 * p.scan_ms, 600_000 + p.scan_ms);
      const stale = old && (p.has_conn ? p.conn !== 'connected' : true);
      point.set(p.name, p.quality === 2 ? null : p.value);
      quality = Math.max(quality, p.quality === 2 ? 2 : stale ? 1 : p.quality) as 0 | 1 | 2;
    }
    if (pts.length < c.uses!.length) quality = 2;                 // an input with no value in the last day
    const win = new Map<string, number | null>();
    for (const w of windows(c.ast!)) {
      const from = new Date(ts - w.minutes * 60_000);
      const [r] = await sql<{ v: number | null }[]>`
        with s as (select ts, value, lead(ts) over (order by ts) as nxt from samples s join tags t on t.id = s.tag_id
                   where t.name = ${w.tag} and s.ts > ${from} and s.ts <= ${new Date(ts)} and s.quality = 0)
        select case ${w.fn}
          when 'avg' then (select avg(value) from s) when 'wmin' then (select min(value) from s) when 'wmax' then (select max(value) from s)
          when 'stddev' then (select stddev_samp(value) from s)
          -- a counter only counts up: a drop (counter reset at a batch change) is not a negative rate
          when 'rate' then (select greatest(0, ((array_agg(value order by ts desc))[1] - (array_agg(value order by ts))[1])
                                   / nullif(extract(epoch from max(ts) - min(ts)) / 60, 0)) from s)
          when 'total' then (select sum(value * extract(epoch from coalesce(nxt, ${new Date(ts)}::timestamptz) - ts)) / 3600 from s)
        end as v`;
      win.set(winKey(w), r?.v ?? null);
    }
    const v = evaluate(c.ast!, (n) => point.get(n) ?? null, (k) => win.get(k) ?? null);
    // The result has the quality of its inputs. Good inputs with no result (e.g. 0 / 0 while a machine stands) store
    // nothing: that is not bad data.
    if (v == null && quality === 0) continue;
    out.push([t.id, ts, v, null, v == null ? 2 : quality, null]);
  }
  if (out.length) await ingest(sql, null, out);
  return out.length;
}

/** A calculated tag made after its inputs had data: computes it over the inputs' past (at most `maxDays`), so its
 *  trend and reports are not empty before the day it was made. Point formulas only (a window formula over weeks of
 *  raw data is too heavy for a background job). Adds values before the tag's first value only, never changes one
 *  (raw data stays append-only); no value where an input has none in the hour before (a gap stays a gap).
 *  One slice of `sliceDays` per tag per run, newest first, until the start of the inputs. */
export async function runCalcBackfill(sql: Sql, maxDays = 60, sliceDays = 2, now = Date.now()): Promise<number> {
  const tags = await sql<CalcTag[]>`select id, name, expression, scan_ms from tags where kind = 'calc' and active`;
  let n = 0;
  for (const t of tags) {
    let ast: Node;
    try { ast = parse(t.expression); } catch { continue; }
    if (windows(ast).length) continue;
    const uses = [...inputs(ast)];
    const ins = await sql<{ id: number; name: string; scan_ms: number }[]>`select id, name, scan_ms from tags where name = any(${uses})`;
    if (!uses.length || ins.length < uses.length) continue;
    const [first] = await sql<{ ts: Date | null }[]>`select min(ts) as ts from samples where tag_id = ${t.id}`;
    if (!first?.ts) continue;                    // the live job writes the first value; the back-fill works back from it
    const starts = await sql<{ ts: Date | null }[]>`select (select min(ts) from samples where tag_id = i) as ts from unnest(${ins.map((i) => i.id)}::int[]) i`;
    if (starts.some((r) => !r.ts)) continue;
    const step = Math.max(t.scan_ms, 60_000);
    const floor = Math.max(...starts.map((r) => r.ts!.getTime()), now - maxDays * 86400_000);
    let end = Math.ceil(first.ts.getTime() / step) * step - step;     // the last grid time before the first value
    while (end >= floor) {
      const from = Math.max(floor, end - sliceDays * 86400_000);
      const rows = await sql<{ tag_id: number; ts: Date; value: number | null; quality: number }[]>`
        select tag_id, ts, value, quality from samples where tag_id = any(${ins.map((i) => i.id)}::int[])
          and ts > ${new Date(from - 3600_000)} and ts <= ${new Date(end)} order by ts`;
      const byId = new Map(ins.map((i) => [i.id, i]));
      const last = new Map<string, { value: number | null; quality: number; ts: number; scan: number }>();
      const out: [number, number, number | null, null, 0 | 1 | 2, null][] = [];
      let k = 0;
      for (let ts = Math.ceil(from / step) * step; ts <= end; ts += step) {
        while (k < rows.length && rows[k]!.ts.getTime() <= ts) {
          const r = rows[k++]!;
          const i = byId.get(r.tag_id)!;
          last.set(i.name, { value: r.value, quality: r.quality, ts: r.ts.getTime(), scan: i.scan_ms });
        }
        if (uses.some((u) => !last.has(u) || ts - last.get(u)!.ts > 3600_000)) continue;
        let quality: 0 | 1 | 2 = 0;
        for (const u of uses) {
          const p = last.get(u)!;
          const stale = ts - p.ts > Math.max(3 * p.scan, 600_000 + p.scan);   // same rule as the live job
          quality = Math.max(quality, p.quality === 2 ? 2 : stale ? 1 : p.quality) as 0 | 1 | 2;
        }
        const v = evaluate(ast, (x) => (last.get(x)!.quality === 2 ? null : last.get(x)!.value), () => null);
        out.push([t.id, ts, v, null, v == null ? 2 : quality, null]);
      }
      for (let i = 0; i < out.length; i += 5000) await ingest(sql, null, out.slice(i, i + 5000));
      n += out.length;
      if (out.length) break;                     // one slice per run; an empty slice (a gap) goes on to the one before
      end = from - step;
    }
  }
  return n;
}

// ------------------------------------------------------------------------------------------- batches from a tag
/** A machine without TrueBatch: its batch-id tag opens a batch when a value appears and closes it when it changes. */
export async function runBatchesFromTags(sql: Sql): Promise<number> {
  const tags = await sql<{ id: number; machine_id: number; product_tag: number | null }[]>`
    select t.id, t.machine_id::int, (select p.id from tags p where p.machine_id = t.machine_id and p.role = 'product' and p.active limit 1) as product_tag
    from tags t where t.role = 'batch_id' and t.active and t.machine_id is not null`;
  let n = 0;
  for (const t of tags) {
    const [last] = await sql<{ start_ts: Date; end_ts: Date | null; batch_no: string; id: number }[]>`
      select id::int, start_ts, end_ts, batch_no from batches where machine_id = ${t.machine_id} and source = 'tag' order by start_ts desc limit 1`;
    const since = last ? (last.end_ts ?? last.start_ts) : new Date(Date.now() - 400 * 86400_000);
    const rows = await sql<{ ts: Date; text_value: string | null; quality: number }[]>`
      select ts, text_value, quality from samples where tag_id = ${t.id} and ts > ${since} order by ts limit 50000`;
    // History that arrived later than newer data (a buffer replay, a back-fill): batches before the earliest known one.
    const [first] = await sql<{ start_ts: Date }[]>`select start_ts from batches where machine_id = ${t.machine_id} and source = 'tag' order by start_ts limit 1`;
    if (first) n += await batchesBefore(sql, t.id, t.machine_id, t.product_tag, first.start_ts);
    let open = last && !last.end_ts ? { id: last.id, no: last.batch_no } : null;
    for (const r of rows) {
      if (r.quality === 2) continue;
      const v = (r.text_value ?? '').trim();
      if (open && v !== open.no) {
        await sql`update batches set end_ts = ${r.ts} where id = ${open.id} and end_ts is null`;
        open = null; n++;
      }
      if (!open && v) {
        const product = await productAt(sql, t.product_tag, r.ts);
        const [b] = await sql<{ id: number }[]>`insert into batches (machine_id, batch_no, product, start_ts, source)
          values (${t.machine_id}, ${v}, ${product}, ${r.ts}, 'tag') on conflict (machine_id, batch_no, source) do nothing returning id::int`;
        if (b) { open = { id: b.id, no: v }; n++; }
      }
    }
  }
  return n;
}

async function productAt(sql: Sql, productTag: number | null, ts: Date) {
  if (!productTag) return '';
  // the product in force at the start: a product tag is stored when it changes, so the last value before the start
  // (or one set within 10 min after it, for a product changed with the batch) and not only one sent at the start
  const [p] = await sql<{ text_value: string | null }[]>`select text_value from samples where tag_id = ${productTag}
    and ts <= ${new Date(ts.getTime() + 600_000)} and ts > ${new Date(ts.getTime() - 30 * 86400_000)} and quality <> 2
    and coalesce(text_value, '') <> '' order by ts desc limit 1`;
  return p?.text_value ?? '';
}

/** Batches recorded without a product (before the product lookup above): fill in the product in force at the start. */
export async function fillBatchProducts(sql: Sql): Promise<number> {
  const bs = await sql<{ id: number; start_ts: Date; product_tag: number | null }[]>`
    select b.id::int, b.start_ts, (select p.id from tags p where p.machine_id = b.machine_id and p.role = 'product' and p.active limit 1) as product_tag
    from batches b where b.product = '' and b.source = 'tag' order by b.start_ts limit 200`;
  let n = 0;
  for (const b of bs) {
    const product = await productAt(sql, b.product_tag, b.start_ts);
    if (product) { await sql`update batches set product = ${product} where id = ${b.id} and product = ''`; n++; }
  }
  return n;
}

/** Batches in batch-id values older than the earliest batch already known (each one closed by the next change). */
async function batchesBefore(sql: Sql, tagId: number, machineId: number, productTag: number | null, before: Date): Promise<number> {
  const rows = await sql<{ ts: Date; text_value: string | null; quality: number }[]>`
    select ts, text_value, quality from samples where tag_id = ${tagId} and ts < ${before} and ts > ${new Date(before.getTime() - 400 * 86400_000)}
    order by ts limit 50000`;
  let n = 0;
  let cur: { no: string; start: Date } | null = null;
  const close = async (end: Date) => {
    if (!cur) return;
    const product = await productAt(sql, productTag, cur.start);
    const r = await sql`insert into batches (machine_id, batch_no, product, start_ts, end_ts, source) values (${machineId}, ${cur.no}, ${product}, ${cur.start}, ${end}, 'tag')
      on conflict (machine_id, batch_no, source) do nothing returning id`;
    n += r.length;
    cur = null;
  };
  for (const r of rows) {
    if (r.quality === 2) continue;
    const v = (r.text_value ?? '').trim();
    if (cur && v !== cur.no) await close(r.ts);
    if (!cur && v) cur = { no: v, start: r.ts };
  }
  await close(before);
  return n;
}

// ------------------------------------------------------------------------------------------- scheduler
export function startJobs(sql: Sql, log: (msg: string, e?: unknown) => void, extra: { name: string; everyMs: number; run: () => Promise<unknown> }[] = []): Jobs {
  const list = [
    { name: 'partitions', everyMs: 3600_000, run: () => sql`select ensure_partitions(2, 3)` },
    { name: 'retention', everyMs: 86400_000, run: () => sql`select apply_retention()` },
    { name: 'rollups', everyMs: 15_000, run: () => runRollups(sql, 3000) },
    { name: 'calc', everyMs: 5_000, run: () => runCalcTags(sql) },
    { name: 'calc-history', everyMs: 20_000, run: () => runCalcBackfill(sql) },
    { name: 'alarms', everyMs: 10_000, run: () => runAlarms(sql) },
    { name: 'batches', everyMs: 30_000, run: () => runBatchesFromTags(sql) },
    { name: 'batch-products', everyMs: 600_000, run: () => fillBatchProducts(sql) },
    ...extra,
  ];
  const last = new Map<string, number>();
  const busy = new Set<string>();
  let stopped = false;
  const tick = async () => {
    for (const j of list) {
      if (stopped || busy.has(j.name) || Date.now() - (last.get(j.name) ?? 0) < j.everyMs) continue;
      busy.add(j.name);
      last.set(j.name, Date.now());
      j.run().catch((e) => log(`job ${j.name} failed`, e)).finally(() => busy.delete(j.name));
    }
  };
  const timer = setInterval(() => void tick(), 1000);
  void tick();
  return {
    stop: () => { stopped = true; clearInterval(timer); },
    runOnce: async () => { for (const j of list) await j.run(); },
  };
}
