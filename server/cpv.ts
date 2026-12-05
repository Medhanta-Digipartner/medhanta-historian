import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Sql, Tx } from './db.js';
import { requirePermission } from './auth.js';
import { Refusal, productNames, type Master } from './master.js';
import { limsLimits, parseLimitText, readingLimits, type Links } from './links.js';
import { windowStats } from './routes/data.js';
import { imr, ruleBreakSummary, show } from '../shared/spc.js';
import { editionName } from '../shared/editions.js';
import { signedActions } from './routes/auth.js';

// A4 continued process verification (CPV) of IN-PROCESS critical process parameters (phase 2). Operations already
// runs the batch-level CPV of results (yield, CQAs); the historian adds what only it holds: the time series of the
// CPP tags (tags marked "CPP" in Set-up) inside each batch. For each finished batch x CPP tag the job keeps the
// batch-window statistics and the VALIDATED range read live from the owning product:
//   1. TrueBatch reading_v1: the in-process limits of the master batch record for the tag's spec key (field or parameter)
//   2. LIMS result_v1: the spec limit text of the test (test key or in-process field) for the batch's lot
//   3. else the tag's signed historian action limits
// The trend across batches uses the SPC engine (I-MR, Nelson rules, Ppk). A CPV report per product and period is made
// and approved in one e-signature (historian.cpv.approve). Published: report.cpv_parameter_v1 and report.cpv_report_v1.

const DAY = 86400_000;
/** "In range" = the batch mean is inside the validated range and less than this share of the batch was outside it. */
export const OUTSIDE_SHARE_OK = 0.01;
/** Edge of the validated range: the latest batch mean within this share of the range width from a bound. */
export const EDGE_SHARE = 0.1;
/** Ppk below this is a CPV signal (with enough batches). */
export const PPK_SIGNAL = 1.33;

type Valid = { lo: number | null; hi: number | null; source: 'truebatch' | 'lims' | 'historian' | 'none'; ref: string };

/** Time (s) a tag spent outside [lo, hi] in a window, from raw good values held until the next value. */
async function outsideSeconds(sql: Sql | Tx, tagId: number, from: Date, to: Date, lo: number | null, hi: number | null) {
  if (lo == null && hi == null) return 0;
  const [r] = await sql<{ s: number }[]>`
    with s as (select ts, value, quality, least(coalesce(lead(ts) over (order by ts), ${to}::timestamptz), ${to}::timestamptz) as nxt
      from samples where tag_id = ${tagId} and ts >= ${from} and ts < ${to})
    select coalesce(sum(extract(epoch from nxt - ts)) filter (where quality = 0 and ((${lo}::float8 is not null and value < ${lo}::float8)
      or (${hi}::float8 is not null and value > ${hi}::float8))), 0)::float8 as s from s`;
  return r?.s ?? 0;
}

/** Most chunks one run works through (a backlog of chunks x `max` rows; the next run goes on). */
export const CPV_MAX_CHUNKS = 50;

/**
 * Computes the CPV row of each finished batch x CPP tag not done yet, oldest first, in chunks of `max` until all are
 * done (R10-4: one chunk per run left a backlog of new batches waiting for later runs). A batch with no values yet is
 * passed over (a collector buffer may still send them) and the cursor moves on past it. Returns rows added.
 */
export async function runCpv(sql: Sql, links: Links, now = Date.now(), max = 200): Promise<number> {
  let n = 0;
  let after: { endKey: string; batchId: number; tagId: number } | null = null;
  for (let chunk = 0; chunk < CPV_MAX_CHUNKS; chunk++) {
    const r = await cpvChunk(sql, links, now, max, after);
    n += r.added;
    if (!r.last || r.seen < max) break;
    after = r.last;
  }
  return n;
}

async function cpvChunk(sql: Sql, links: Links, now: number, max: number, after: { endKey: string; batchId: number; tagId: number } | null) {
  // the batches of a machine come from TrueBatch when it has any, else from its batch-id tag (never both: no double count)
  const todo = await sql<{ batch_id: number; batch_no: string; edition: string | null; product: string; machine_id: number; start_ts: Date; end_ts: Date; end_key: string; tag_id: number; tag: string; key: string | null }[]>`
    select b.id::int as batch_id, b.batch_no, b.edition, b.product, b.machine_id::int, b.start_ts, b.end_ts, b.end_ts::text as end_key, t.id as tag_id, t.name as tag, t.spec_test_key as key
    from batches b join tags t on t.machine_id = b.machine_id and t.cpp and t.active and t.data_type = 'number'
    where b.end_ts is not null and b.end_ts < ${new Date(now - 10 * 60_000)} and b.end_ts > ${new Date(now - 400 * DAY)} and b.product <> ''
      and b.source = (case when exists (select from batches x where x.machine_id = b.machine_id and x.source = 'truebatch') then 'truebatch' else 'tag' end)
      and not exists (select from cpv_parameters c where c.batch_id = b.id and c.tag_id = t.id)
      and ${after ? sql`(b.end_ts, b.id, t.id) > (${after.endKey}::timestamptz, ${after.batchId}::bigint, ${after.tagId}::int)` : sql`true`}
    order by b.end_ts, b.id, t.id limit ${max}`;
  const tail = todo[todo.length - 1];
  const last = tail ? { endKey: tail.end_key, batchId: tail.batch_id, tagId: tail.tag_id } : null;
  if (!todo.length) return { added: 0, seen: 0, last };
  const batchNos = [...new Set(todo.map((r) => r.batch_no))];
  const keys = [...new Set(todo.map((r) => r.key).filter((k): k is string => !!k))];
  const tb = keys.length ? await readingLimits(links, batchNos, keys, todo.map((r) => r.edition)) : null;
  const lims = keys.length ? await limsLimits(links, batchNos, keys) : null;
  const signed = await sql<{ tag_id: number; action_lo: number | null; action_hi: number | null; version: number }[]>`
    select tag_id, action_lo, action_hi, version from signed_limits where tag_id = any(${[...new Set(todo.map((r) => r.tag_id))]})`;
  let n = 0;
  for (const r of todo) {
    const valid = validatedRange(r, tb, lims, signed);
    const st = await windowStats(sql, r.tag_id, r.start_ts, r.end_ts);
    if (st.n === 0 && now - r.end_ts.getTime() < DAY) continue;       // values may still come from a collector buffer
    const out = await outsideSeconds(sql, r.tag_id, r.start_ts, r.end_ts, valid.lo, valid.hi);
    const span = (r.end_ts.getTime() - r.start_ts.getTime()) / 1000;
    const inRange = valid.lo == null && valid.hi == null || st.avg == null ? null
      : (valid.lo == null || st.avg >= valid.lo) && (valid.hi == null || st.avg <= valid.hi) && out <= OUTSIDE_SHARE_OK * span;
    const res = await sql`insert into cpv_parameters (batch_id, tag_id, machine_id, product, batch_no, start_ts, end_ts, n, avg, min, max, sd, bad_n,
        valid_lo, valid_hi, valid_source, valid_ref, outside_s, in_range)
      values (${r.batch_id}, ${r.tag_id}, ${r.machine_id}, ${r.product}, ${r.batch_no}, ${r.start_ts}, ${r.end_ts}, ${st.n}, ${st.avg}, ${st.min}, ${st.max}, ${st.sd}, ${st.bad},
        ${valid.lo}, ${valid.hi}, ${valid.source}, ${valid.ref}, ${out}, ${inRange})
      on conflict (batch_id, tag_id) do nothing returning id`;
    n += res.length;
  }
  return { added: n, seen: todo.length, last };
}

export function validatedRange(r: { batch_no: string; edition?: string | null; tag_id: number; key: string | null },
  tb: { edition?: string; batch_number: string; field: string; parameter: string | null; low_limit: number | null; high_limit: number | null; limit_of: string | null; unit: string | null }[] | null,
  lims: { lot_number: string; key: string; limit_text: string | null }[] | null,
  signed: { tag_id: number; action_lo: number | null; action_hi: number | null; version: number }[]): Valid {
  if (r.key && tb) {
    // the batch's own edition (a batch number could be in two editions); a batch from a batch-id tag: any edition
    const hits = tb.filter((x) => x.batch_number === r.batch_no && (!r.edition || !x.edition || x.edition === r.edition) && (x.field === r.key || x.parameter === r.key));
    const pick = hits.find((x) => x.limit_of === 'mean') ?? hits[0];
    if (pick) return { lo: pick.low_limit, hi: pick.high_limit, source: 'truebatch', ref: `${editionName(pick.edition ?? r.edition)} batch record ${r.batch_no}: ${pick.parameter ?? pick.field}${pick.limit_of ? ` (${pick.limit_of})` : ''}${pick.unit ? `, ${pick.unit}` : ''}` };
  }
  if (r.key && lims) {
    const hit = lims.map((x) => ({ x, p: x.lot_number === r.batch_no && x.key === r.key ? parseLimitText(x.limit_text) : null })).find((y) => y.p);
    if (hit?.p) return { lo: hit.p.lo, hi: hit.p.hi, source: 'lims', ref: `LIMS spec ${r.key} of lot ${r.batch_no}: ${hit.x.limit_text}` };
  }
  const s = signed.find((x) => x.tag_id === r.tag_id);
  if (s && (s.action_lo != null || s.action_hi != null)) return { lo: s.action_lo, hi: s.action_hi, source: 'historian', ref: `signed historian action limits v${s.version}` };
  return { lo: null, hi: null, source: 'none', ref: '' };
}

interface CpvRow { batchNo: string; machineId: number; start: Date; end: Date; n: number; avg: number | null; min: number | null; max: number | null; sd: number | null;
  validLo: number | null; validHi: number | null; validSource: string; validRef: string; outsideS: number; inRange: boolean | null }

/** The CPV analysis of one product x CPP tag over a period: batch means trended (I-MR, Nelson), Ppk, signals. */
export async function cpvAnalysis(sql: Sql | Tx, product: string, tagId: number, from: Date, to: Date) {
  const rows = await sql<CpvRow[]>`select batch_no as "batchNo", machine_id::int as "machineId", start_ts as "start", end_ts as "end", n, avg, min, max, sd,
      valid_lo as "validLo", valid_hi as "validHi", valid_source as "validSource", valid_ref as "validRef", outside_s as "outsideS", in_range as "inRange"
    from cpv_parameters where product = ${product} and tag_id = ${tagId} and end_ts >= ${from} and end_ts < ${to} and n > 0 and avg is not null order by end_ts`;
  const [tag] = await sql<{ name: string; unit: string; key: string | null }[]>`select name, unit, spec_test_key as key from tags where id = ${tagId}`;
  // the validated range most batches had (it can change with a new master version; each batch keeps its own)
  const counts = new Map<string, { lo: number | null; hi: number | null; source: string; ref: string; n: number }>();
  for (const r of rows) {
    const k = `${r.validLo}|${r.validHi}|${r.validSource}`;
    const c = counts.get(k) ?? { lo: r.validLo, hi: r.validHi, source: r.validSource, ref: r.validRef, n: 0 };
    c.n++; counts.set(k, c);
  }
  const valid = [...counts.values()].sort((a, b) => b.n - a.n)[0] ?? { lo: null, hi: null, source: 'none', ref: '', n: 0 };
  const means = rows.map((r) => r.avg!);
  const chart = imr(means, { lsl: valid.lo, usl: valid.hi });
  const signals: string[] = [];
  const out = rows.filter((r) => r.inRange === false).map((r) => r.batchNo);
  if (out.length) signals.push(`Outside the validated range: ${out.join(', ')}.`);
  if (chart.nelson.length) signals.push(`Trend rules: ${ruleBreakSummary(chart.nelson)}.`);
  const last = means[means.length - 1];
  if (last != null && valid.lo != null && valid.hi != null && valid.hi > valid.lo) {
    const w = valid.hi - valid.lo;
    if (last - valid.lo < EDGE_SHARE * w || valid.hi - last < EDGE_SHARE * w) signals.push(`Latest batch ${rows[rows.length - 1]!.batchNo} is near the edge of the validated range.`);
  }
  if (chart.ppk != null && chart.ppk < PPK_SIGNAL) signals.push(`Ppk ${chart.ppk.toFixed(2)} is below ${PPK_SIGNAL}.`);
  if (valid.source === 'none') signals.push('No validated range found (no spec key match in TrueBatch or LIMS, and no signed action limits).');
  return {
    product, tagId, tag: tag?.name ?? '?', unit: tag?.unit ?? '', specKey: tag?.key ?? null, from, to, rows,
    valid: { lo: valid.lo, hi: valid.hi, source: valid.source, ref: valid.ref },
    chart: { n: chart.n, mean: show(chart.mean), ucl: show(chart.ucl), lcl: show(chart.lcl), sigmaWithin: show(chart.sigmaWithin), sigmaOverall: show(chart.sigmaOverall),
      ppk: show(chart.ppk, 3), cpk: show(chart.cpk, 3), capabilityNote: chart.capabilityNote, nelson: chart.nelson, note: chart.note },
    signals,
  };
}

const periodBody = z.object({ product: z.string().min(1).max(80), from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

/** Plant-day period [from 00:00, to + 1 day 00:00) in the display time zone. */
async function period(q: Sql | Tx, tz: string, from: string, to: string) {
  if (from > to) throw new Refusal('The period must start before it ends.');
  const [w] = await q<{ a: Date; b: Date }[]>`select (${from}::date::timestamp at time zone ${tz}) as a, ((${to}::date + 1)::timestamp at time zone ${tz}) as b`;
  return w!;
}

/** The CPV summary of a product over a period: every CPP tag that has batches in it. */
export async function cpvSummary(q: Sql | Tx, tz: string, product: string, from: string, to: string) {
  const w = await period(q, tz, from, to);
  const tags = await q<{ tag_id: number }[]>`select distinct tag_id from cpv_parameters where product = ${product} and end_ts >= ${w.a} and end_ts < ${w.b} order by tag_id`;
  const out = [];
  for (const t of tags) {
    const a = await cpvAnalysis(q, product, t.tag_id, w.a, w.b);
    out.push({ tagId: t.tag_id, tag: a.tag, unit: a.unit, batches: a.rows.length, mean: a.chart.mean, sd: a.chart.sigmaOverall, ppk: a.chart.ppk, cpk: a.chart.cpk,
      valid: a.valid, outOfRange: a.rows.filter((r) => r.inRange === false).map((r) => r.batchNo), signals: a.signals });
  }
  return { product, from, to, parameters: out };
}

export function cpvRoutes(app: FastifyInstance, sql: Sql, master: Master, tz: string) {
  const read = requirePermission('historian.cpv.read', 'historian.cpv.approve');

  // Products x CPP tags with batches, and their open signals in the last year.
  app.get('/api/cpv/overview', { preHandler: read }, async () => {
    const rows = await sql<{ product: string; tagId: number; tag: string; unit: string; batches: number; outOfRange: number; noRange: number; last: Date }[]>`
      select c.product, c.tag_id as "tagId", t.name as tag, t.unit, count(*)::int as batches, count(*) filter (where c.in_range = false)::int as "outOfRange",
        count(*) filter (where c.valid_source = 'none')::int as "noRange", max(c.end_ts) as last
      from cpv_parameters c join tags t on t.id = c.tag_id where c.end_ts > now() - interval '400 days' and c.n > 0
      group by c.product, c.tag_id, t.name, t.unit order by c.product, t.name`;
    const names = await productNames(master, [...new Set(rows.map((r) => r.product))]);
    const cpps = await sql`select t.id::int, t.name, t.unit, t.spec_test_key as "specKey", t.machine_id::int as "machineId" from tags t where t.cpp and t.active order by t.name`;
    const reports = await sql`select id::int, product, product_name as "productName", period_from as "from", period_to as "to", conclusion, approved_by_name as "approvedBy", approved_at as "approvedAt"
      from cpv_reports order by approved_at desc limit 50`;
    return { rows: rows.map((r) => ({ ...r, productName: names.get(r.product) ?? null })), cpps, reports };
  });

  app.get('/api/cpv/trend', { preHandler: read }, async (req, reply) => {
    const q = z.object({ product: z.string().min(1).max(80), tagId: z.coerce.number().int().positive(), days: z.coerce.number().int().min(7).max(400).default(365) }).safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'invalid' });
    return cpvAnalysis(sql, q.data.product, q.data.tagId, new Date(Date.now() - q.data.days * DAY), new Date(Date.now() + DAY));
  });

  // What a report over a period would say (preview before signing).
  app.get('/api/cpv/summary', { preHandler: read }, async (req, reply) => {
    const q = periodBody.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'invalid', problems: ['Pick a product and a period.'] });
    return cpvSummary(sql, tz, q.data.product, q.data.from, q.data.to);
  });

  app.get<{ Params: { id: string } }>('/api/cpv/reports/:id', { preHandler: read }, async (req, reply) => {
    const id = Number(req.params.id);
    const [r] = Number.isInteger(id) && id > 0 ? await sql`select r.id::int, r.product, r.product_name as "productName", r.period_from as "from", r.period_to as "to",
        r.summary, r.conclusion, r.approved_by_name as "approvedBy", r.approved_at as "approvedAt", s.reason, s.meaning
      from cpv_reports r join signatures s on s.id = r.signature_id where r.id = ${id}` : [];
    if (!r) return reply.code(404).send({ error: 'not_found' });
    return r;
  });

  // The CPV report: made and approved in one e-signature (the summary is computed again at signing and hashed).
  const body = periodBody.extend({ conclusion: z.string().trim().min(3).max(4000) });
  signedActions.set('cpv.approve', {
    permission: 'historian.cpv.approve',
    meaning: 'Approved CPV report (in-process parameters)',
    objectType: 'cpv_report',
    async prepare(q, payload) {
      const p = body.parse(payload);
      const summary = await cpvSummary(q, tz, p.product, p.from, p.to);
      if (!summary.parameters.length) throw new Refusal('No CPP batches of this product in the period.');
      return { objectId: `${p.product}:${p.from}:${p.to}`, content: { ...summary, conclusion: p.conclusion },
        summary: `CPV report ${p.product}, ${p.from} to ${p.to}: ${summary.parameters.length} parameter(s), ${summary.parameters.reduce((a, x) => a + x.signals.length, 0)} signal(s)` };
    },
    async apply(tx, user, payload, signatureId) {
      const p = body.parse(payload);
      const summary = await cpvSummary(tx, tz, p.product, p.from, p.to);
      const name = (await productNames(master, [p.product])).get(p.product) ?? '';
      const [r] = await tx<{ id: number }[]>`insert into cpv_reports (product, product_name, period_from, period_to, summary, conclusion, signature_id, approved_by_name)
        values (${p.product}, ${name}, ${p.from}, ${p.to}, ${tx.json(summary as never)}, ${p.conclusion}, ${signatureId}, ${user.fullName}) returning id::int`;
      return { reportId: r!.id };
    },
  });
}
