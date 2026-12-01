import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Sql } from '../db.js';
import { requirePermission } from '../auth.js';

// A2: arbitrary-interval interpolated and aggregated queries. One /api/query endpoint resamples one or more tags to any
// step with an aggregate (min/max/avg/first/last/count) from the rollups + raw, or PI-style interpolated/hold values
// from the bracketing good raw samples. Read-only, information only; interpolated cells are labelled, never written
// back. Reuses the readings-route date_bin SQL shape. Optional CSV (PI-DataLink-style pull) for the Excel sites.

const MAX_BUCKETS = 200_000;             // same ceiling as series()
const GAP_S = 11 * 60;                   // a gap wider than this is "no data" (collector resends a flat value every 10 min)

export function queryRoutes(app: FastifyInstance, sql: Sql) {
  app.get('/api/query', { preHandler: requirePermission() }, async (req, reply) => {
    const q = z.object({
      tags: z.string().regex(/^\d+(,\d+){0,11}$/),
      from: z.coerce.date(), to: z.coerce.date(),
      step: z.coerce.number().int().min(1).max(366 * 86400),          // seconds
      agg: z.enum(['min', 'max', 'avg', 'first', 'last', 'count', 'interpolated']).default('avg'),
      source: z.enum(['auto', 'raw', '1m', '1h']).default('auto'),
      interp: z.enum(['linear', 'hold']).default('linear'),
      format: z.enum(['json', 'csv']).default('json'),
    }).safeParse(req.query);
    if (!q.success || q.data.to <= q.data.from) {
      return reply.code(400).send({ error: 'invalid', problems: ['Pick up to 12 tags, a time range and a step (seconds).'] });
    }
    const d = q.data;
    const ids = d.tags.split(',').map(Number);
    const stepMs = d.step * 1000;
    const buckets = Math.floor((d.to.getTime() - d.from.getTime()) / stepMs);
    if (buckets < 1) return reply.code(400).send({ error: 'invalid', problems: ['The step is longer than the whole range.'] });
    if (buckets * ids.length > MAX_BUCKETS) {
      return reply.code(400).send({ error: 'too_big', problems: [`That is ${buckets} buckets × ${ids.length} tags. Use a longer step or a shorter range.`] });
    }
    const meta = await sql<{ id: number; name: string; unit: string; dataType: string }[]>`
      select id, name, unit, data_type as "dataType" from tags where id = any(${ids}) and data_type = 'number'`;
    // The bucket grid is anchored like the readings route so edges line up with the rollups.
    const anchor = d.from.getTime();
    const times: number[] = [];
    for (let i = 0; i < buckets; i++) times.push(anchor + i * stepMs);

    // Source by step/span, unless forced. Rollups only help at a whole-minute step and up.
    const spanS = (d.to.getTime() - d.from.getTime()) / 1000;
    const chooseSource = (): 'raw' | '1m' | '1h' =>
      d.source !== 'auto' ? d.source : (d.step < 60 ? 'raw' : d.step < 3600 || spanS <= 8 * 86400 ? '1m' : '1h');

    const out: { tagId: number; name: string; unit: string; agg: string; source: string; points: { t: number; v: number | null; uncertain?: boolean }[] }[] = [];
    for (const m of meta) {
      if (d.agg === 'interpolated') {
        out.push({ tagId: m.id, name: m.name, unit: m.unit, agg: d.agg, source: 'raw',
          points: await interpolate(sql, m.id, times, stepMs, d.interp) });
      } else {
        const src = d.step < 60 && d.source === 'auto' ? 'raw' : chooseSource();
        out.push({ tagId: m.id, name: m.name, unit: m.unit, agg: d.agg, source: src,
          points: await aggregate(sql, m.id, d.from, d.to, stepMs, anchor, d.agg, src) });
      }
    }
    if (d.format === 'csv') {
      void reply.header('content-type', 'text/csv; charset=utf-8');
      void reply.header('content-disposition', 'attachment; filename="historian-query.csv"');
      return csv(out, times, d.agg);
    }
    return { tags: meta, step: d.step, agg: d.agg, from: d.from, to: d.to, series: out };
  });
}

// Aggregate from the rollups (step >= 1 min) or raw (sub-minute), one bucket per step, good values only.
async function aggregate(sql: Sql, tagId: number, from: Date, to: Date, stepMs: number, anchor: number,
                         agg: 'min' | 'max' | 'avg' | 'first' | 'last' | 'count', source: 'raw' | '1m' | '1h') {
  const anchorTs = new Date(anchor);
  const stepIv = `${stepMs / 1000} seconds`;
  type Row = { b: Date; avg: number | null; min: number | null; max: number | null; first: number | null; last: number | null; n: number };
  let rows: Row[];
  if (source === 'raw') {
    rows = await sql<Row[]>`
      with s as (select ts, value from samples where tag_id = ${tagId} and ts >= ${from} and ts < ${to} and quality = 0 and value is not null)
      select date_bin(${stepIv}::interval, ts, ${anchorTs}) as b,
        avg(value) as avg, min(value) as min, max(value) as max,
        (array_agg(value order by ts))[1] as first, (array_agg(value order by ts desc))[1] as last, count(*)::int as n
      from s group by 1 order by 1`;
  } else {
    const tbl = source === '1m' ? sql`rollup_1m` : sql`rollup_1h`;
    rows = await sql<Row[]>`
      with r as (select bucket, avg, min, max, first, last, n from ${tbl} where tag_id = ${tagId} and bucket >= ${from} and bucket < ${to} and n > 0)
      select date_bin(${stepIv}::interval, bucket, ${anchorTs}) as b,
        sum(avg * n) / nullif(sum(n), 0) as avg, min(min) as min, max(max) as max,
        (array_agg(first order by bucket) filter (where first is not null))[1] as first,
        (array_agg(last order by bucket desc) filter (where last is not null))[1] as last, sum(n)::int as n
      from r group by 1 order by 1`;
  }
  const pick = (r: Row): number | null => agg === 'count' ? r.n : agg === 'avg' ? r.avg : agg === 'min' ? r.min : agg === 'max' ? r.max : agg === 'first' ? r.first : r.last;
  const byBucket = new Map(rows.map((r) => [r.b.getTime(), r]));
  const points: { t: number; v: number | null }[] = [];
  for (let t = anchor; t < to.getTime(); t += stepMs) {
    const r = byBucket.get(t);
    points.push({ t: t / 1000, v: r ? pick(r) : agg === 'count' ? 0 : null });
  }
  return points;
}

// Interpolated/hold value at each grid time from the bracketing good raw samples (PI "interpolated" semantics). A cell
// is marked uncertain when it spans a data gap (> GAP_S between the two samples), or when only one side exists.
async function interpolate(sql: Sql, tagId: number, times: number[], stepMs: number, mode: 'linear' | 'hold') {
  const iso = times.map((t) => new Date(t).toISOString());
  const rows = await sql<{ i: number; before_v: number | null; before_t: Date | null; after_v: number | null; after_t: Date | null }[]>`
    select x.i::int,
      bfr.value as before_v, bfr.ts as before_t,
      aft.value as after_v, aft.ts as after_t
    from unnest(${iso}::timestamptz[]) with ordinality as x(at, i)
    left join lateral (select value, ts from samples where tag_id = ${tagId} and ts <= x.at and quality = 0 and value is not null order by ts desc limit 1) bfr on true
    left join lateral (select value, ts from samples where tag_id = ${tagId} and ts > x.at and quality = 0 and value is not null order by ts asc limit 1) aft on true`;
  const by = new Map(rows.map((r) => [r.i, r]));
  return times.map((t, k) => {
    const r = by.get(k + 1);
    if (!r || r.before_v == null && r.after_v == null) return { t: t / 1000, v: null, uncertain: true };
    if (r.before_v == null) return { t: t / 1000, v: r.after_v, uncertain: true };                 // before the first value
    if (r.after_v == null) return { t: t / 1000, v: r.before_v, uncertain: true };                 // after the last value (held)
    const b = r.before_t!.getTime(), a = r.after_t!.getTime();
    const gap = (a - b) / 1000 > GAP_S;
    if (mode === 'hold') return { t: t / 1000, v: r.before_v, uncertain: gap };
    const frac = a === b ? 0 : (t - b) / (a - b);
    const v = r.before_v + (r.after_v - r.before_v) * frac;
    return { t: t / 1000, v, uncertain: gap };
  });
}

function csv(out: { name: string; points: { t: number; v: number | null }[] }[], times: number[], agg: string) {
  const head = ['time_iso', 'time_epoch', ...out.map((s) => `${s.name}${agg === 'interpolated' ? ' (interpolated)' : ` (${agg})`}`)];
  const lines = [head.join(',')];
  for (let i = 0; i < times.length; i++) {
    const row = [new Date(times[i]!).toISOString(), String(times[i]! / 1000),
      ...out.map((s) => { const v = s.points[i]?.v; return v == null ? '' : String(v); })];
    lines.push(row.join(','));
  }
  return lines.join('\n') + '\n';
}
