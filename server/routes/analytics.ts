import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Sql } from '../db.js';
import { parseId, requirePermission } from '../auth.js';
import { series } from './data.js';
import { cusum, imr, mean, sampleStd, xbarR, type Spec } from '../../shared/spc.js';

// A5: ISA-18.2 alarm-management analytics (read-only over the existing alarms). Alarm rate over time, flood detection,
// bad-actor ranking and stale/standing alarms. Grouped "by area" from the asset model (B) when present, else by the
// tag's machine/group. Information only; nothing is signed.
// A3: SPC charts (I-MR, Xbar-R, CUSUM) over a tag, computed with shared/spc.ts (the ported engines) and drawn with the
// existing uPlot Chart. View-only: SPC limits that drive an alarm/CPV decision become a signed limit set in a later
// phase.

// Nearest 'area' ancestor label per machine, from the asset tree (empty when there is no asset model).
const AREA_CTE = (sql: Sql) => sql`
  area_of as (
    with recursive climb as (
      select n.machine_id as machine_id, n.parent_id, n.kind, n.label, 0 as depth from asset_nodes n where n.machine_id is not null
      union all
      select c.machine_id, p.parent_id, p.kind, p.label, c.depth + 1 from climb c join asset_nodes p on p.id = c.parent_id
    )
    select machine_id, (array_agg(label order by depth) filter (where kind = 'area'))[1] as area from climb group by machine_id
  )`;

export function analyticsRoutes(app: FastifyInstance, sql: Sql) {
  // ---------------------------------------------------------------- A5 alarm analytics
  app.get('/api/alarm-analytics', { preHandler: requirePermission() }, async (req, reply) => {
    const q = z.object({ from: z.coerce.date(), to: z.coerce.date(), machineId: z.coerce.number().int().optional(),
      bucket: z.enum(['10m', '1h', '1d']).default('10m'), staleHours: z.coerce.number().min(1).max(720).default(24),
      chatter: z.coerce.number().int().min(2).max(100).default(5) }).safeParse(req.query);
    if (!q.success || q.data.to <= q.data.from) return reply.code(400).send({ error: 'invalid', problems: ['Pick a time range.'] });
    const d = q.data;
    const mClause = d.machineId ? sql`and t.machine_id = ${d.machineId}` : sql``;
    const iv = { '10m': '10 minutes', '1h': '1 hour', '1d': '1 day' }[d.bucket];
    const windowMin = (d.to.getTime() - d.from.getTime()) / 60000;

    // Rate: alarm starts per bucket (ISA-18.2 target < 1 per 10 minutes); every bucket of the range, empty ones as 0.
    const rate = await sql<{ t: Date; count: number }[]>`
      with c as (select date_bin(${iv}::interval, a.start_ts, ${d.from}) as t, count(*)::int as count
        from alarms a join tags t on t.id = a.tag_id
        where a.start_ts >= ${d.from} and a.start_ts < ${d.to} ${mClause} group by 1)
      select g.t, coalesce(c.count, 0)::int as count
      from generate_series(${d.from}::timestamptz, ${d.to}::timestamptz - interval '1 microsecond', ${iv}::interval) g(t)
      left join c on c.t = g.t order by g.t`;

    // Per 10-minute windows for the target metric and flood detection (grouped by operator area / machine).
    const per10 = await sql<{ w: Date; area: string | null; machine_id: number; count: number }[]>`
      with ${AREA_CTE(sql)}
      select date_bin('10 minutes'::interval, a.start_ts, ${d.from}) as w, ar.area, t.machine_id::int as machine_id, count(*)::int as count
      from alarms a join tags t on t.id = a.tag_id left join area_of ar on ar.machine_id = t.machine_id
      where a.start_ts >= ${d.from} and a.start_ts < ${d.to} ${mClause}
      group by 1, 2, 3 order by 1`;
    const total = per10.reduce((s, r) => s + r.count, 0);
    const byWindow = new Map<number, number>();
    for (const r of per10) byWindow.set(r.w.getTime(), (byWindow.get(r.w.getTime()) ?? 0) + r.count);
    const peak10 = Math.max(0, ...byWindow.values());
    const FLOOD = 10;                                   // ISA-18.2: > 10 alarms in 10 min is a flood
    const floods = per10.filter((r) => r.count > FLOOD).map((r) => ({ window: r.w, area: r.area, machineId: r.machine_id, count: r.count }))
      .sort((a, b) => b.count - a.count).slice(0, 50);
    const floodWindows = [...byWindow.values()].filter((c) => c > FLOOD).length;

    // Bad actors: top tags by alarm count and by standing (in-alarm) time — the 80/20.
    const badActors = await sql<{ tagId: number; tag: string; machineId: number | null; area: string | null; count: number; standingS: number; actionN: number }[]>`
      with ${AREA_CTE(sql)}
      select a.tag_id as "tagId", t.name as tag, t.machine_id::int as "machineId", ar.area,
        count(*)::int as count, coalesce(sum(extract(epoch from coalesce(a.end_ts, now()) - a.start_ts)), 0)::int as "standingS",
        count(*) filter (where a.level = 'action')::int as "actionN"
      from alarms a join tags t on t.id = a.tag_id left join area_of ar on ar.machine_id = t.machine_id
      where a.start_ts < ${d.to} and coalesce(a.end_ts, now()) >= ${d.from} ${mClause}
      group by a.tag_id, t.name, t.machine_id, ar.area order by count desc, "standingS" desc limit 10`;

    // Chattering: tags that alarmed many times in the window (repeat count).
    const chattering = badActors.filter((b) => b.count >= d.chatter).map((b) => ({ tagId: b.tagId, tag: b.tag, count: b.count }));

    // Stale / standing: open alarms, unacknowledged, older than the threshold.
    const stale = await sql<{ id: number; tag: string; machineId: number | null; level: string; start: Date; ageH: number }[]>`
      select a.id::int, t.name as tag, t.machine_id::int as "machineId", a.level, a.start_ts as start,
        round(extract(epoch from now() - a.start_ts) / 3600)::int as "ageH"
      from alarms a join tags t on t.id = a.tag_id
      where a.end_ts is null and not exists (select from alarm_acks k where k.alarm_id = a.id)
        and a.start_ts < now() - make_interval(hours => ${d.staleHours}) ${mClause}
      order by a.start_ts limit 100`;

    return {
      from: d.from, to: d.to, bucket: d.bucket,
      summary: { total, perTenMin: total / Math.max(1, windowMin / 10), peakTenMin: peak10, target: 1, floodWindows, floodThreshold: FLOOD },
      rate: rate.map((r) => ({ t: r.t.getTime() / 1000, count: r.count })),
      floods, badActors, chattering, stale, staleHours: d.staleHours,
    };
  });

  // ---------------------------------------------------------------- A3 SPC charts
  app.get('/api/spc', { preHandler: requirePermission() }, async (req, reply) => {
    const q = z.object({ tagId: z.coerce.number().int().positive(), from: z.coerce.date(), to: z.coerce.date(),
      chart: z.enum(['imr', 'xbar', 'cusum']).default('imr'), source: z.enum(['raw', '1m', '1h']).default('1m'),
      n: z.coerce.number().int().min(2).max(10).default(5), limit: z.coerce.number().int().min(10).max(2000).default(300),
      target: z.coerce.number().optional(), k: z.coerce.number().min(0).optional(), h: z.coerce.number().min(0).optional() }).safeParse(req.query);
    if (!q.success || q.data.to <= q.data.from) return reply.code(400).send({ error: 'invalid', problems: ['Pick a tag and a time range.'] });
    const d = q.data;
    const [tag] = await sql<{ id: number; name: string; unit: string; dataType: string }[]>`
      select id, name, unit, data_type as "dataType" from tags where id = ${d.tagId}`;
    if (!tag) return reply.code(404).send({ error: 'not_found' });
    if (tag.dataType !== 'number') return reply.code(400).send({ error: 'invalid', problems: ['SPC needs a numeric tag.'] });
    const [lim] = await sql<{ action_lo: number | null; action_hi: number | null }[]>`select action_lo, action_hi from signed_limits where tag_id = ${d.tagId}`;
    const spec: Spec = { lsl: lim?.action_lo ?? null, usl: lim?.action_hi ?? null };

    // Good points in time order (rollup means, hourly means or raw good values), newest `limit` kept.
    const s = await series(sql, d.tagId, d.from, d.to, d.source);
    const pts: { t: number; v: number }[] = [];
    for (let i = 0; i < s.t.length; i++) if (s.v[i] != null) pts.push({ t: s.t[i]!, v: s.v[i]! });
    const kept = pts.slice(Math.max(0, pts.length - d.limit));
    const values = kept.map((p) => p.v);

    if (d.chart === 'imr') {
      return { chart: 'imr', tag, spec, points: kept, ...imr(values, spec) };
    }
    if (d.chart === 'xbar') {
      const k = Math.floor(values.length / d.n);
      const subgroups: number[][] = [];
      const subTimes: number[] = [];
      for (let g = 0; g < k; g++) { subgroups.push(values.slice(g * d.n, g * d.n + d.n)); subTimes.push(kept[g * d.n + d.n - 1]!.t); }
      return { chart: 'xbar', tag, spec, subgroupTimes: subTimes, ...xbarR(subgroups, spec) };
    }
    // cusum: default target/slack/decision from the series (k ≈ 0.5σ, h ≈ 5σ); computed with shared/spc.ts (worker
    // /spc/cusum exists for very long dense-raw windows and matches this on the shared vector).
    const st = imr(values).sigmaWithin ?? sampleStd(values) ?? 0;
    const target = d.target ?? mean(values.length ? values : [0]);
    const kk = d.k ?? 0.5 * st;
    const hh = d.h ?? 5 * st;
    const r = cusum(values, target, kk, hh);
    return { chart: 'cusum', tag, spec, times: kept.map((p) => p.t), values,
      target, k: kk, h: hh, sigma: st, cPlus: r.cPlus, cMinus: r.cMinus, signal: r.signal,
      firstOoc: r.firstOoc, firstOocT: r.firstOoc != null ? kept[r.firstOoc]?.t ?? null : null };
  });
}
