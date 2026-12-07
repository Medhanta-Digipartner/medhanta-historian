import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Sql } from '../db.js';
import { parseId, requirePermission } from '../auth.js';
import { machineNames, productLabel, productNames, type Master } from '../master.js';
import { machineActivity } from '../activity.js';

// A plant day in the one suite style: "2026-12-01" -> "1 Dec 2026".
const dayWords = (day: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(`${day}T00:00:00Z`)).replace(/\bSept\b/, 'Sep');

// Trends, batch overlay and reports. A trend picks its source by zoom: raw for short ranges, 1-minute rollups up to
// a week, 1-hour rollups beyond (each with min/max so a spike is never hidden by averaging).

const RAW_MAX_S = 6 * 3600;
const MIN_MAX_S = 8 * 86400;

export type Series = { tagId: number; source: 'raw' | '1m' | '1h'; t: number[]; v: (number | null)[]; lo?: (number | null)[]; hi?: (number | null)[];
  q?: number[]; text?: (string | null)[] };

export async function series(sql: Sql, tagId: number, from: Date, to: Date, force?: 'raw' | '1m' | '1h'): Promise<Series> {
  const span = (to.getTime() - from.getTime()) / 1000;
  const source = force ?? (span <= RAW_MAX_S ? 'raw' : span <= MIN_MAX_S ? '1m' : '1h');
  if (source === 'raw') {
    const rows = await sql<{ t: number; v: number | null; x: string | null; q: number }[]>`
      select extract(epoch from ts)::float8 as t, value as v, text_value as x, quality as q from samples
      where tag_id = ${tagId} and ts >= ${from} and ts <= ${to} order by ts limit 200000`;
    return breakGaps({ tagId, source, t: rows.map((r) => r.t), v: rows.map((r) => (r.q === 2 ? null : r.v)), q: rows.map((r) => r.q),
      ...(rows.some((r) => r.x != null) ? { text: rows.map((r) => r.x) } : {}) }, RAW_GAP_S);
  }
  const table = source === '1m' ? sql`rollup_1m` : sql`rollup_1h`;
  const rows = await sql<{ t: number; v: number | null; lo: number | null; hi: number | null }[]>`
    select extract(epoch from bucket)::float8 as t, avg as v, min as lo, max as hi from ${table}
    where tag_id = ${tagId} and bucket >= ${from} and bucket <= ${to} order by bucket`;
  return breakGaps({ tagId, source, t: rows.map((r) => r.t), v: rows.map((r) => r.v), lo: rows.map((r) => r.lo), hi: rows.map((r) => r.hi) },
    source === '1m' ? RAW_GAP_S + 60 : 2 * 3600);
}

// The collector stores a value at least every 10 minutes while connected (deadband or not), so a longer gap means no
// data (collector or machine off). The trend shows a break there instead of drawing a line across it.
const RAW_GAP_S = 11 * 60;
function breakGaps(s: Series, maxGap: number): Series {
  const out: Series = { ...s, t: [], v: [], ...(s.lo ? { lo: [], hi: [] } : {}), ...(s.q ? { q: [] } : {}), ...(s.text ? { text: [] } : {}) };
  for (let i = 0; i < s.t.length; i++) {
    if (i > 0 && s.t[i]! - s.t[i - 1]! > maxGap) {
      out.t.push(s.t[i - 1]! + 1); out.v.push(null); out.lo?.push(null); out.hi?.push(null); out.q?.push(2); out.text?.push(null);
    }
    out.t.push(s.t[i]!); out.v.push(s.v[i]!); out.lo?.push(s.lo![i]!); out.hi?.push(s.hi![i]!); out.q?.push(s.q![i]!); out.text?.push(s.text![i]!);
  }
  return out;
}

/** Step-wise time-weighted statistics of one tag over a window from raw data (good values only). */
export async function windowStats(sql: Sql, tagId: number, from: Date, to: Date) {
  const [r] = await sql<{ n: number; avg: number | null; min: number | null; max: number | null; sd: number | null; bad: number }[]>`
    select count(*) filter (where quality = 0)::int as n, avg(value) filter (where quality = 0) as avg, min(value) filter (where quality = 0) as min,
      max(value) filter (where quality = 0) as max, stddev_samp(value) filter (where quality = 0) as sd, count(*) filter (where quality <> 0)::int as bad
    from samples where tag_id = ${tagId} and ts >= ${from} and ts < ${to}`;
  return r!;
}

/** Seconds a tag spent outside its limits in a window, from raw values held until the next value. */
export async function timeOutside(sql: Sql, tagId: number, from: Date, to: Date) {
  const [r] = await sql<{ alert_s: number; action_s: number; gap_s: number }[]>`
    with l as (select * from signed_limits where tag_id = ${tagId}),
    s as (
      select ts, value, quality, least(coalesce(lead(ts) over (order by ts), ${to}::timestamptz), ${to}::timestamptz) as nxt
      from samples where tag_id = ${tagId} and ts >= ${from} and ts < ${to}
    )
    select
      coalesce(sum(extract(epoch from nxt - ts)) filter (where quality = 0 and ((value < l.alert_lo) or (value > l.alert_hi))), 0)::float8 as alert_s,
      coalesce(sum(extract(epoch from nxt - ts)) filter (where quality = 0 and ((value < l.action_lo) or (value > l.action_hi))), 0)::float8 as action_s,
      coalesce(sum(extract(epoch from nxt - ts)) filter (where quality <> 0), 0)::float8 as gap_s
    from s left join l on true`;
  return r!;
}

export function dataRoutes(app: FastifyInstance, sql: Sql, master: Master, tz: string) {
  app.get('/api/trend', { preHandler: requirePermission() }, async (req, reply) => {
    const q = z.object({ tags: z.string().regex(/^\d+(,\d+){0,11}$/), from: z.coerce.date(), to: z.coerce.date(),
      source: z.enum(['raw', '1m', '1h']).optional() }).safeParse(req.query);
    if (!q.success || q.data.to <= q.data.from) return reply.code(400).send({ error: 'invalid', problems: ['Pick up to 12 tags and a time range.'] });
    const ids = q.data.tags.split(',').map(Number);
    const meta = await sql<{ id: number; name: string; unit: string; dataType: string }[]>`
      select t.id, t.name, t.unit, t.data_type as "dataType" from tags t where t.id = any(${ids})`;
    const limits = await sql`select tag_id as "tagId", alert_lo as "alertLo", alert_hi as "alertHi", action_lo as "actionLo", action_hi as "actionHi"
      from signed_limits where tag_id = any(${ids})`;
    const alarms = await sql`select id::int, tag_id as "tagId", level, direction, start_ts as "start", end_ts as "end", worst from alarms
      where tag_id = any(${ids}) and start_ts <= ${q.data.to} and coalesce(end_ts, now()) >= ${q.data.from} order by start_ts limit 500`;
    const out = [];
    for (const id of ids) out.push(await series(sql, id, q.data.from, q.data.to, q.data.source));
    return { tags: meta, limits, alarms, series: out };
  });

  // Live view of one machine: last value, quality and limit state of each tag, and the last hour as a sparkline.
  app.get<{ Params: { id: string } }>('/api/machines/:id/live', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    if (!id) return reply.code(400).send({ error: 'invalid' });
    const names = await machineNames(sql, master, [id]);
    const machine = names.get(id);
    if (!machine) return reply.code(404).send({ error: 'not_found' });
    const tags = await sql`
      select t.id, t.name, t.unit, t.description, t.data_type as "dataType", t.kind, t.role, t.tag_group as "group",
        last.ts, last.value, last.text_value as "text", last.quality, extract(epoch from now() - last.ts)::int as "ageS", t.scan_ms as "scanMs",
        cs.state as "connState",
        l.alert_lo as "alertLo", l.alert_hi as "alertHi", l.action_lo as "actionLo", l.action_hi as "actionHi",
        (select a.level from alarms a where a.tag_id = t.id and a.end_ts is null order by (a.level = 'action') desc limit 1) as "alarm",
        (select coalesce(json_agg(json_build_array(extract(epoch from r.bucket)::int, round(r.avg::numeric, 4)) order by r.bucket), '[]')
           from rollup_1m r where r.tag_id = t.id and r.bucket > now() - interval '60 minutes') as spark
      from tags t
      left join signed_limits l on l.tag_id = t.id
      left join connection_status cs on cs.connection_id = t.connection_id
      left join lateral (select ts, value, text_value, quality from samples s where s.tag_id = t.id and s.ts > now() - interval '1 day'
                         order by ts desc limit 1) last on true
      where t.machine_id = ${id} and t.active order by t.name`;
    const [batch] = await sql`select id::int, batch_no as "batchNo", product, start_ts as "start" from batches
      where machine_id = ${id} and end_ts is null order by start_ts desc limit 1`;
    const findings = await sql`select id::int, kind, severity, title, start_ts as "start", last_ts as "last", detail from findings
      where machine_id = ${id} and closed_at is null order by last_ts desc limit 10`;
    const alarms = await sql`select a.id::int, t.name as tag, a.level, a.direction, a.limit_value as "limit", a.start_ts as "start", a.worst,
        exists (select from alarm_acks k where k.alarm_id = a.id) as acked
      from alarms a join tags t on t.id = a.tag_id where t.machine_id = ${id} and a.end_ts is null order by a.start_ts desc`;
    // "Last value" = the newest good value stored for the connection's tags (what the live table shows), or the
    // collector's own report if that is newer. The collector report alone can be empty (e.g. after a restart).
    const conn = await sql`select c.name, c.kind, s.state, s.last_error as "lastError",
        greatest(s.last_value_at, (select max(x.ts) from samples x where x.quality = 0 and x.ts > now() - interval '1 day'
          and x.tag_id in (select t.id from tags t where t.connection_id = c.id))) as "lastValueAt"
      from connections c left join connection_status s on s.connection_id = c.id where c.machine_id = ${id}`;
    const batchOut = batch ? { ...batch, productText: batch.product ? productLabel(await productNames(master, [batch.product]), batch.product) : '' } : null;
    // P-13: running or idle, the same rule the alarms follow (server/activity.ts)
    const now = Date.now();
    const act = (await machineActivity(sql, { from: now - 60_000, to: now, machineIds: [id] })).get(id);
    return { machine, tags, batch: batchOut, findings, alarms, connections: conn, running: act ? act.at(now) : true, now: new Date(now) };
  });

  // ---- readings (logsheet) ----
  // A table of readings at regular times, newest first, paged. interval raw = every stored value (other tags held at
  // their last value, marked); 1m / 15m / 1h = either the average over the interval (from the rollups, with min/max and
  // a flag when bad values were in it) or the spot reading at the end of each interval (last value at that time).
  app.get('/api/readings', { preHandler: requirePermission() }, async (req, reply) => {
    const q = z.object({ machineId: z.coerce.number().int().optional(), tags: z.string().regex(/^\d+(,\d+){0,19}$/).optional(),
      from: z.coerce.date(), to: z.coerce.date(), interval: z.enum(['raw', '1m', '15m', '1h']).default('15m'), mode: z.enum(['avg', 'spot']).default('avg'),
      page: z.coerce.number().int().min(0).default(0), size: z.coerce.number().int().min(10).max(500).default(100) }).safeParse(req.query);
    if (!q.success || q.data.to <= q.data.from) return reply.code(400).send({ error: 'invalid', problems: ['Pick a machine or tags and a period.'] });
    const d = q.data;
    const tags = await sql<{ id: number; name: string; unit: string; kind: string; dataType: string; role: string }[]>`
      select id, name, unit, kind, data_type as "dataType", role from tags where active and data_type <> 'text'
        and ${d.tags ? sql`id = any(${d.tags.split(',').map(Number)})` : d.machineId ? sql`machine_id = ${d.machineId} and role not in ('batch_id', 'product')` : sql`false`}
      order by name limit 20`;
    if (!tags.length) return { tags: [], rows: [], total: 0 };
    const ids = tags.map((t) => t.id);
    const limits = await sql`select tag_id as "tagId", alert_lo as "alertLo", alert_hi as "alertHi", action_lo as "actionLo", action_hi as "actionHi",
      version, signature_id is not null as signed from signed_limits where tag_id = any(${ids})`;
    const from = d.from, to = d.to > new Date() ? new Date() : d.to;
    type Cell = { v: number | null; q: number | null; min?: number | null; max?: number | null; held?: boolean; n?: number };
    let times: Date[] = [];
    let total = 0;
    if (d.interval === 'raw') {
      // one row per second: values stored within the same second (e.g. a machine value and a calculated tag) share a row
      const [c] = await sql<{ n: number }[]>`select count(distinct date_trunc('second', ts))::int as n from samples where tag_id = any(${ids}) and ts >= ${from} and ts <= ${to}`;
      total = c!.n;
      times = (await sql<{ ts: Date }[]>`select distinct date_trunc('second', ts) as ts from samples where tag_id = any(${ids}) and ts >= ${from} and ts <= ${to}
        order by 1 desc offset ${d.page * d.size} limit ${d.size}`).map((r) => r.ts);
    } else {
      const step = { '1m': 60, '15m': 900, '1h': 3600 }[d.interval] * 1000;
      const last = Math.floor(to.getTime() / step) * step;            // interval starts, newest first
      const first = Math.ceil(from.getTime() / step) * step;
      total = Math.max(0, Math.floor((last - first) / step) + 1);
      for (let k = d.page * d.size; k < Math.min(total, (d.page + 1) * d.size); k++) times.push(new Date(last - k * step));
    }
    const rows: { t: Date; cells: Record<number, Cell> }[] = times.map((t) => ({ t, cells: {} }));
    if (!times.length) return { tags, limits, rows: [], total, interval: d.interval, mode: d.mode };
    const iso = times.map((t) => t.toISOString());
    if (d.interval === 'raw' || d.mode === 'spot') {
      // spot = the value at that moment: the last stored value at or before it (within a day); exact = stored then
      const step = d.interval === 'raw' ? 0 : { '1m': 60, '15m': 900, '1h': 3600 }[d.interval];
      const at = d.interval === 'raw' ? times.map((t) => new Date(t.getTime() + 999).toISOString()) : times.map((t) => new Date(Math.min(t.getTime() + step * 1000, to.getTime())).toISOString());
      const vals = await sql<{ i: number; tag_id: number; value: number | null; quality: number; ts: Date }[]>`
        select x.i::int, tg.id as tag_id, s.value, s.quality, s.ts
        from unnest(${at}::timestamptz[]) with ordinality as x(at, i) cross join unnest(${ids}::int[]) as tg(id)
        join lateral (select value, quality, ts from samples where tag_id = tg.id and ts <= x.at and ts > x.at - interval '1 day'
                      order by ts desc limit 1) s on true`;
      for (const v of vals) rows[v.i - 1]!.cells[v.tag_id] = { v: v.quality === 2 ? null : v.value, q: v.quality,
        ...(d.interval === 'raw' ? { held: v.ts.getTime() < times[v.i - 1]!.getTime() } : {}) };
    } else {
      const lo = new Date(Math.min(...times.map((t) => t.getTime()))), hi = new Date(Math.max(...times.map((t) => t.getTime())) + 3600_000);
      const vals = d.interval === '1h'
        ? await sql<{ b: Date; tag_id: number; avg: number | null; min: number | null; max: number | null; n: number; bad: number }[]>`
            select bucket as b, tag_id, avg, min, max, n, bad_n as bad from rollup_1h where tag_id = any(${ids}) and bucket >= ${lo} and bucket < ${hi}`
        : await sql<{ b: Date; tag_id: number; avg: number | null; min: number | null; max: number | null; n: number; bad: number }[]>`
            select date_bin(${d.interval === '1m' ? '1 minute' : '15 minutes'}::interval, bucket, '2000-01-01'::timestamptz) as b, tag_id,
              sum(avg * n) / nullif(sum(n), 0) as avg, min(min) as min, max(max) as max, sum(n)::int as n, sum(bad_n)::int as bad
            from rollup_1m where tag_id = any(${ids}) and bucket >= ${lo} and bucket < ${hi} group by 1, 2`;
      const idx = new Map(times.map((t, i) => [t.getTime(), i]));
      for (const v of vals) {
        const i = idx.get(v.b.getTime());
        if (i == null) continue;
        rows[i]!.cells[v.tag_id] = { v: v.avg, min: v.min, max: v.max, n: v.n, q: v.n === 0 ? 2 : v.bad > 0 ? 1 : 0 };
      }
    }
    return { tags, limits, rows, total, interval: d.interval, mode: d.interval === 'raw' ? 'spot' : d.mode, from, to };
  });

  // ---- batches ----
  app.get('/api/batches', { preHandler: requirePermission() }, async (req) => {
    const q = z.object({ machineId: z.coerce.number().int().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
    const rows = await sql<{ product: string }[]>`select b.id::int, b.machine_id::int as "machineId", b.batch_no as "batchNo", b.product, b.start_ts as "start", b.end_ts as "end", b.source, b.edition,
      extract(epoch from coalesce(b.end_ts, now()) - b.start_ts)::int as "durationS"
      from batches b where ${q.machineId ? sql`b.machine_id = ${q.machineId}` : sql`true`} order by b.start_ts desc limit ${q.limit}`;
    const names = await productNames(master, rows.map((r) => r.product));
    return rows.map((r) => ({ ...r, productName: names.get(r.product) ?? null, productMissing: names.get(r.product) === null }));
  });

  // Overlay: one tag over several batches, time measured from each batch start (1-minute means; raw for <2 h batches).
  app.get('/api/batch-overlay', { preHandler: requirePermission() }, async (req, reply) => {
    const q = z.object({ tag: z.coerce.number().int().positive(), batches: z.string().regex(/^\d+(,\d+){0,19}$/) }).safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'invalid' });
    const ids = q.data.batches.split(',').map(Number);
    const bs = await sql<{ id: number; batchNo: string; product: string; start: Date; end: Date | null }[]>`
      select id::int, batch_no as "batchNo", product, start_ts as "start", end_ts as "end" from batches where id = any(${ids}) order by start_ts`;
    const out = [];
    for (const b of bs) {
      const end = b.end ?? new Date();
      const s = await series(sql, q.data.tag, b.start, end, '1m');
      const t0 = b.start.getTime() / 1000;
      out.push({ batch: b, t: s.t.map((t) => t - t0), v: s.v });
    }
    return { tagId: q.data.tag, batches: out };
  });

  // ---- reports ----
  // Daily: each tag of a machine (or all): min/max/avg, time outside alert/action limits, bad-quality time, alarms.
  app.get('/api/reports/daily', { preHandler: requirePermission() }, async (req, reply) => {
    const q = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), machineId: z.coerce.number().int().optional() }).safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'invalid' });
    const [w] = await sql<{ from: Date; to: Date }[]>`
      select (${q.data.day}::date::timestamp at time zone ${tz}) as "from", ((${q.data.day}::date + 1)::timestamp at time zone ${tz}) as "to"`;
    return report(sql, master, w!.from, w!.to, q.data.machineId ?? null, { title: `Daily report ${dayWords(q.data.day)}`, tz });
  });
  app.get<{ Params: { id: string } }>('/api/reports/batch/:id', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    const [b] = id ? await sql<{ machine_id: number; batch_no: string; product: string; start_ts: Date; end_ts: Date | null }[]>`
      select machine_id::int, batch_no, product, start_ts, end_ts from batches where id = ${id}` : [];
    if (!b) return reply.code(404).send({ error: 'not_found' });
    const names = await productNames(master, [b.product]);
    return report(sql, master, b.start_ts, b.end_ts ?? new Date(), b.machine_id,
      { title: `Batch report ${b.batch_no}${b.product ? ` · ${productLabel(names, b.product)}` : ''}`, tz,
        batch: { id, batchNo: b.batch_no, product: b.product, productName: names.get(b.product) ?? null, productMissing: names.get(b.product) === null, running: !b.end_ts } });
  });
}

async function report(sql: Sql, master: Master, from: Date, to: Date, machineId: number | null, extra: Record<string, unknown>) {
  const tags = await sql<{ id: number; name: string; unit: string; description: string; machine_id: number | null; data_type: string; role: string }[]>`
    select id, name, unit, description, machine_id::int, data_type, role from tags
    where active and data_type = 'number' and ${machineId ? sql`machine_id = ${machineId}` : sql`true`} order by name`;
  const rows = [];
  for (const t of tags) {
    const st = await windowStats(sql, t.id, from, to);
    // A counter (good / reject count) is reported as what was made in the period, not as a mean; a state code has no
    // meaningful mean or spread either.
    const kind = t.role === 'good_count' || t.role === 'reject_count' ? 'counter' : t.role === 'state' ? 'state' : 'value';
    // sum of the counts up (a reset to zero at a new batch is not counted as negative production)
    const made = kind === 'counter' ? (await sql<{ made: number | null }[]>`select sum(greatest(d, 0)) as made from
      (select value - lag(value) over (order by ts) as d from samples where tag_id = ${t.id} and ts >= ${from} and ts < ${to} and quality = 0) x`)[0]?.made ?? null : null;
    if (kind !== 'value') { st.avg = null; st.sd = null; }
    const out = await timeOutside(sql, t.id, from, to);
    const [lim] = await sql`select alert_lo as "alertLo", alert_hi as "alertHi", action_lo as "actionLo", action_hi as "actionHi", version,
      signature_id is not null as signed from signed_limits where tag_id = ${t.id}`;
    rows.push({ tagId: t.id, name: t.name, unit: t.unit, description: t.description, machineId: t.machine_id, kind, made, ...st,
      alertS: out.alert_s, actionS: out.action_s, gapS: out.gap_s, limits: lim ?? null });
  }
  const alarms = await sql`select a.id::int, t.name as tag, a.level, a.direction, a.limit_value as "limit", a.start_ts as "start", a.end_ts as "end", a.worst,
      k.user_name as "ackBy", k.at as "ackAt", k.comment as "ackComment", (l.tag_id is not null and l.signature_id is null) as "unsignedLimit"
    from alarms a join tags t on t.id = a.tag_id left join alarm_acks k on k.alarm_id = a.id
      left join tag_limits l on l.tag_id = a.tag_id and l.version = a.limit_version
    where a.start_ts < ${to} and coalesce(a.end_ts, now()) >= ${from} and ${machineId ? sql`t.machine_id = ${machineId}` : sql`true`}
    order by a.start_ts`;
  const findings = await sql`select id::int, kind, severity, title, start_ts as "start", last_ts as "last" from findings
    where start_ts < ${to} and last_ts >= ${from} and ${machineId ? sql`machine_id = ${machineId}` : sql`true`} order by start_ts`;
  const machine = machineId ? (await machineNames(sql, master, [machineId])).get(machineId) ?? null : null;
  return { ...extra, from, to, generatedAt: new Date(), machine, tags: rows, alarms, findings };
}
