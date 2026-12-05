import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Sql, Tx } from './db.js';
import { audit } from './audit.js';
import { parseId, requirePermission } from './auth.js';
import { Refusal, requireActiveMachine, type Master } from './master.js';
import { MlOff, type MlClient } from './ml.js';
import { machineData, machineTags, shortName } from './mldata.js';
import { limsValues, parseLimitText, tbValues, trueBatchOn, type LabValue, type Links } from './links.js';
import { storeModel } from './routes/ml.js';

// C6 soft sensors (phase 4): predict a lab result of a batch from its process tags, in real time.
//   Train (engineer): the machine's finished batches of one product, paired with a lab result read live from LIMS
//     (result_v1, by test name), TrueBatch (reading_v1, by field, e.g. hardness) or, on a DEMO installation only, the
//     simulated lab (demo_lab_results). The worker fits PLS on the batches' running means and validates it on the
//     last 25 % of the batches, held out (ml/soft.py). The spec comes with the lab data (limit text / record limits).
//   Approve (QA, e-signature): only a model that passed its held-out validation can be approved.
//   Use: every 5 min the running batch (and a just-finished one) is predicted with its 90 % interval; a prediction
//     outside the spec (inside the training range) raises a 'soft' finding. ADVISORY ONLY: shown everywhere as
//     "predicted, not a release result"; never published to other products, never used for release.

export const SOURCES = ['lims', 'truebatch', 'demo'] as const;
export type SoftSource = (typeof SOURCES)[number];
export const MIN_PAIRS = 15;
export const ADVISORY = 'Predicted, not a release result: the QC result decides.';
const DAY = 86400_000;
const HOLD_MS = 30 * 60_000;
const EXCLUDE_ROLES = new Set(['run', 'good_count', 'reject_count', 'batch_id', 'product', 'state']);

type ModelRow = { id: number; machine_id: number; kind: string; version: number; params: SoftParams; body: Record<string, unknown>; approved_signature_id: number | null };
export interface SoftParams { product: string; source: SoftSource; key: string; testName: string; unit: string; names: string[]; pairs: number;
  spec: { lo: number | null; hi: number | null; text: string; ref: string } | null; demo?: boolean }
interface Batch { id: number; batch_no: string; start: number; end: number | null }

/** Finished batches of a machine and product, oldest first (TrueBatch's when the machine has any, else the tag's). */
export async function productBatches(q: Sql | Tx, machineId: number, product: string, finishedOnly = true) {
  return q<Batch[]>`select id::int, batch_no, extract(epoch from start_ts)::float8 as start, extract(epoch from end_ts)::float8 as end from batches b
    where machine_id = ${machineId} and product = ${product} and ${finishedOnly ? q`end_ts is not null` : q`true`}
      and source = (case when exists (select from batches x where x.machine_id = b.machine_id and x.source = 'truebatch') then 'truebatch' else 'tag' end)
    order by start_ts`;
}

export interface LabSet { values: Map<string, number>; name: string; unit: string; spec: SoftParams['spec'] }

function mode<T>(xs: T[]): T | undefined {
  const c = new Map<string, { v: T; n: number }>();
  for (const x of xs) { const k = JSON.stringify(x); const e = c.get(k) ?? { v: x, n: 0 }; e.n++; c.set(k, e); }
  return [...c.values()].sort((a, b) => b.n - a.n)[0]?.v;
}

/** The lab result per batch number of one test from one source (mean of the values of a batch), with its spec. */
export async function labSet(sql: Sql | Tx, links: Links, source: SoftSource, key: string, batchNos: string[]): Promise<LabSet | null> {
  if (!batchNos.length) return { values: new Map(), name: key, unit: '', spec: null };
  let rows: LabValue[] | null;
  if (source === 'demo') {
    rows = await sql<LabValue[]>`select b.batch_no as lot, d.test_key as key, d.test_name as name, d.value, d.unit, d.limit_text, null::float8 as lo, null::float8 as hi, null::text as limit_of
      from demo_lab_results d join batches b on b.id = d.batch_id where b.batch_no = any(${batchNos}) and d.test_key = ${key}`;
  } else if (source === 'lims') rows = await limsValues(links, batchNos, key);
  else rows = await tbValues(links, batchNos, key);
  if (!rows) return null;
  const acc = new Map<string, number[]>();
  for (const r of rows) if (r.value != null && Number.isFinite(r.value)) acc.set(r.lot, [...(acc.get(r.lot) ?? []), r.value]);
  const values = new Map([...acc].map(([k, v]) => [k, v.reduce((a, b) => a + b, 0) / v.length]));
  let spec: SoftParams['spec'] = null;
  const text = mode(rows.map((r) => r.limit_text).filter((x): x is string => !!x));
  const p = parseLimitText(text);
  if (p && text) spec = { lo: p.lo, hi: p.hi, text, ref: source === 'demo' ? 'DEMO simulated lab spec' : `LIMS limit text "${text}"` };
  if (!spec) {
    const lim = mode(rows.filter((r) => r.lo != null || r.hi != null).sort((a, b) => Number(b.limit_of === 'mean') - Number(a.limit_of === 'mean'))
      .slice(0, Math.max(1, rows.filter((r) => r.limit_of === 'mean').length)).map((r) => ({ lo: r.lo, hi: r.hi, of: r.limit_of })));
    if (lim) spec = { lo: lim.lo, hi: lim.hi, text: lim.lo != null && lim.hi != null ? `${lim.lo} to ${lim.hi}` : lim.lo != null ? `NLT ${lim.lo}` : `NMT ${lim.hi}`,
      ref: `batch record limits${lim.of ? ` (${lim.of})` : ''}` };
  }
  return { values, name: rows[0]?.name ?? key, unit: rows[0]?.unit ?? '', spec };
}

/** The tests that have results for a machine's batches of a product, per source, with how many batches they pair. */
export async function softTests(sql: Sql, links: Links, machineId: number, product: string) {
  const bs = await productBatches(sql, machineId, product);
  const nos = bs.map((b) => b.batch_no);
  const out: { source: SoftSource; key: string; name: string; unit: string; pairs: number; limitText: string | null }[] = [];
  const add = (source: SoftSource, rows: LabValue[] | null) => {
    const by = new Map<string, LabValue[]>();
    for (const r of rows ?? []) by.set(r.key, [...(by.get(r.key) ?? []), r]);
    for (const [key, rs] of by) out.push({ source, key, name: rs[0]!.name, unit: rs[0]!.unit ?? '', pairs: new Set(rs.map((r) => r.lot)).size,
      limitText: mode(rs.map((r) => r.limit_text).filter((x): x is string => !!x)) ?? null });
  };
  if (nos.length) {
    add('demo', await sql<LabValue[]>`select b.batch_no as lot, d.test_key as key, d.test_name as name, d.value, d.unit, d.limit_text
      from demo_lab_results d join batches b on b.id = d.batch_id where b.id = any(${bs.map((b) => b.id)})`);
    if (links.lims) add('lims', await limsValues(links, nos));
    if (trueBatchOn(links)) add('truebatch', await tbValues(links, nos));
  }
  return { batches: bs.length, tests: out.sort((a, b) => b.pairs - a.pairs), minPairs: MIN_PAIRS };
}

/** Default feature tags: the machine's numeric process tags (not counters, states or ids; not calculated). */
export async function defaultSoftNames(sql: Sql | Tx, machineId: number) {
  return (await machineTags(sql as Sql, machineId)).filter((t) => t.kind === 'source' && !EXCLUDE_ROLES.has(t.role)).map((t) => shortName(t.name)).slice(0, 12);
}

async function batchesData(sql: Sql, machineId: number, bs: { start: number; end: number }[], names: string[]) {
  const t: number[] = [];
  const tags: Record<string, (number | null)[]> = Object.fromEntries(names.map((n) => [n, []]));
  const running: (number | null)[] = [];
  for (const b of bs) {
    // from 30 min before the start: a steady tag (deadband) holds the value it had then; the worker cuts the batch out
    const d = await machineData(sql, machineId, new Date(b.start * 1000 - HOLD_MS), new Date(b.end * 1000), 60, names);
    t.push(...d.t);
    for (const n of names) tags[n]!.push(...(d.tags[n] ?? d.t.map(() => null)));
    running.push(...(d.running ?? d.t.map(() => 1)));
  }
  return { t, tags, running };
}

export async function trainSoft(sql: Sql, ml: MlClient, links: Links, o: { machineId: number; product: string; source: SoftSource; key: string; names?: string[]; actor: { id: number | null; fullName: string }; seed?: boolean }) {
  if (o.source === 'lims' && !links.lims) throw new Refusal('LIMS is not linked.');
  if (o.source === 'truebatch' && !trueBatchOn(links)) throw new Refusal('TrueBatch is not linked.');
  const bs = await productBatches(sql, o.machineId, o.product);
  const lab = await labSet(sql, links, o.source, o.key, bs.map((b) => b.batch_no));
  if (!lab) throw new Refusal('The lab results cannot be read now (link off or not granted).');
  const pairs = bs.filter((b) => lab.values.has(b.batch_no) && b.end != null);
  if (pairs.length < MIN_PAIRS) throw new Refusal(`Need at least ${MIN_PAIRS} finished batches of this product with a result; there are ${pairs.length}.`);
  const names = o.names?.length ? o.names : await defaultSoftNames(sql, o.machineId);
  if (!names.length) throw new Refusal('This machine has no process tags to learn from.');
  const d = await batchesData(sql, o.machineId, pairs as { start: number; end: number }[], names);
  const body = await ml.call<Record<string, unknown> & { n: number }>('/soft/fit', { ...d, names, spec: lab.spec ? { lo: lab.spec.lo, hi: lab.spec.hi } : null,
    batches: pairs.map((b) => ({ id: b.batch_no, start: b.start, end: b.end, y: lab.values.get(b.batch_no) })) }, 300_000);
  const params: SoftParams = { product: o.product, source: o.source, key: o.key, testName: lab.name, unit: lab.unit, names: (body.names as string[]) ?? names,
    pairs: body.n, spec: lab.spec, ...(o.source === 'demo' ? { demo: true } : {}) };
  return sql.begin(async (tx) => {
    const m = await storeModel(tx, { machineId: o.machineId, kind: 'soft', params: { ...params, ...(o.seed ? { seed: true } : {}) }, body,
      from: new Date(pairs[0]!.start * 1000), to: new Date(pairs[pairs.length - 1]!.end! * 1000), userId: o.actor.id });
    await audit(tx, { actor: o.actor, action: 'model.train', objectType: 'model', objectId: m.id,
      new: { kind: 'soft', product: o.product, source: o.source, key: o.key, pairs: body.n, validation: summaryOf(body).validation } });
    return { ...m, params, body };
  });
}

/** The model card without the big arrays (validation numbers, tag weights). */
export function summaryOf(body: Record<string, unknown>) {
  const v = (body.validation ?? {}) as Record<string, unknown>;
  const names = (body.names as string[]) ?? [];
  const vip = (body.vip as number[]) ?? [];
  const coef = (body.coef as number[]) ?? [];
  const sd = (body.x_std as number[]) ?? [];
  return { names, components: body.components, n: body.n, halfwidth: body.halfwidth, spec: body.spec, leftOut: (body.left_out as string[] | undefined) ?? [],
    tags: names.map((n, i) => ({ tag: n, vip: vip[i] ?? null, effectPerSd: coef[i] != null && sd[i] != null ? coef[i]! * sd[i]! : null })).sort((a, b) => (b.vip ?? 0) - (a.vip ?? 0)),
    validation: v };
}

const fmt = (x: number) => (Math.abs(x) >= 100 ? x.toFixed(0) : Math.abs(x) >= 10 ? x.toFixed(1) : x.toFixed(2));

/** Scores one batch with one model and keeps the prediction (final once the batch has ended). */
export async function predictBatch(sql: Sql, ml: MlClient, m: ModelRow, b: Batch, now = Date.now()) {
  const end = b.end ?? now / 1000;
  const d = await machineData(sql, m.machine_id, new Date(b.start * 1000 - HOLD_MS), new Date(end * 1000), 60, m.params.names);
  if (d.t.length < 10) return null;
  const r = await ml.call<{ pred: number | null; lo: number; hi: number; status: 'in' | 'near' | 'out' | null; inside: boolean; minutes: number; t2: number; spe: number;
    t2_limit: number; spe_limit: number; contributions: { tag: string; effect: number }[] }>('/soft/score', { model: m.body, t: d.t, tags: d.tags, running: d.running, start: b.start, end: b.end ?? undefined });
  if (r.pred == null) return null;
  const detail = { t2: r.t2, spe: r.spe, t2Limit: r.t2_limit, speLimit: r.spe_limit, top: (r.contributions ?? []).slice(0, 3), modelVersion: m.version };
  const final = b.end != null;
  await sql`insert into soft_predictions (model_id, batch_id, minutes, pred, lo, hi, status, inside, final, detail)
    values (${m.id}, ${b.id}, ${r.minutes}, ${r.pred}, ${r.lo}, ${r.hi}, ${r.status}, ${r.inside}, ${final}, ${sql.json(detail as never)})
    on conflict (model_id, batch_id) do update set at = now(), minutes = excluded.minutes, pred = excluded.pred, lo = excluded.lo, hi = excluded.hi,
      status = excluded.status, inside = excluded.inside, final = excluded.final, detail = excluded.detail
    where not soft_predictions.final`;
  return { ...r, final };
}

async function latestApprovedSoft(sql: Sql) {
  return sql<ModelRow[]>`select distinct on (machine_id, params->>'product', params->>'source', params->>'key') *
    from models where kind = 'soft' and approved_signature_id is not null
    order by machine_id, params->>'product', params->>'source', params->>'key', version desc`;
}

/** The job: running batches (and just-finished ones) of each approved soft sensor; a new model first predicts the
 *  batches of the last 7 days (so its record shows at once). Out of spec (inside the training range) = a finding. */
export async function runSoft(sql: Sql, ml: MlClient, now = Date.now()) {
  let n = 0;
  for (const m of await latestApprovedSoft(sql)) {
    const bs = await sql<Batch[]>`select b.id::int, b.batch_no, extract(epoch from b.start_ts)::float8 as start, extract(epoch from b.end_ts)::float8 as end from batches b
      where b.machine_id = ${m.machine_id} and b.product = ${m.params.product} and coalesce(b.end_ts, now()) > ${new Date(now - 7 * DAY)}
        and b.source = (case when exists (select from batches x where x.machine_id = b.machine_id and x.source = 'truebatch') then 'truebatch' else 'tag' end)
        and not exists (select from soft_predictions p where p.model_id = ${m.id} and p.batch_id = b.id and p.final)
      order by b.start_ts limit 60`;
    for (const b of bs) {
      let r;
      try { r = await predictBatch(sql, ml, m, b, now); } catch (e) { if (e instanceof MlOff) throw e; continue; }
      if (!r) continue;
      n++;
      // findings only for what is still actionable: a running batch or one that ended in the last 12 h
      if (b.end != null && now - b.end * 1000 > 12 * 3600_000) continue;
      await softFinding(sql, m, b, r);
    }
  }
  return n;
}

async function softFinding(sql: Sql, m: ModelRow, b: Batch, r: { pred: number | null; lo: number; hi: number; status: string | null; inside: boolean }) {
  const [open] = await sql<{ id: number }[]>`select id::int from findings where model_id = ${m.id} and kind = 'soft' and closed_at is null and detail->>'batchId' = ${String(b.id)}`;
  const p = m.params;
  if (r.status !== 'out' || !r.inside) {
    if (open && b.end == null) await sql`update findings set closed_at = now(), last_ts = now(), detail = detail || ${sql.json({ closedBecause: r.inside ? 'the prediction is back inside the spec' : 'the batch is outside the training range: no reliable prediction' } as never)} where id = ${open.id}`;
    return;
  }
  const spec = p.spec!;
  const whole = (spec.lo != null && r.hi < spec.lo) || (spec.hi != null && r.lo > spec.hi);
  const title = `Predicted ${p.testName.toLowerCase()} ${fmt(r.pred!)} ${p.unit} for batch ${b.batch_no}: outside spec ${spec.text} (predicted, not a release result)`;
  const detail = { batchId: b.id, batchNo: b.batch_no, pred: r.pred, lo: r.lo, hi: r.hi, spec, testName: p.testName, unit: p.unit, source: p.source, advisory: ADVISORY, modelVersion: m.version };
  if (open) {
    await sql`update findings set last_ts = now(), severity = ${whole ? 'alarm' : 'warning'}, title = ${title}, detail = ${sql.json(detail as never)} where id = ${open.id}`;
    return;
  }
  await sql`insert into findings (machine_id, kind, model_id, start_ts, last_ts, severity, title, detail)
    values (${m.machine_id}, 'soft', ${m.id}, now(), now(), ${whole ? 'alarm' : 'warning'}, ${title}, ${sql.json(detail as never)})`;
}

/** Predictions with the lab result beside them (read live), newest batch first. */
async function predictionsWithLab(sql: Sql, links: Links, m: ModelRow, rows: { batchId: number; batchNo: string; start: Date; end: Date | null; at: Date; minutes: number; pred: number; lo: number; hi: number; status: string | null; inside: boolean; final: boolean; detail: unknown }[]) {
  let lab: LabSet | null = null;
  try { lab = await labSet(sql, links, m.params.source, m.params.key, rows.filter((r) => r.end).map((r) => r.batchNo)); } catch { lab = null; }
  return rows.map((r) => ({ ...r, lab: lab?.values.get(r.batchNo) ?? null }));
}

export function softRoutes(app: FastifyInstance, sql: Sql, master: Master, ml?: MlClient, links: Links = {}) {
  const need = () => { if (!ml) throw new MlOff(); return ml; };

  app.get('/api/ml/soft/tests', { preHandler: requirePermission() }, async (req, reply) => {
    const q = z.object({ machineId: z.coerce.number().int().positive(), product: z.string().min(1).max(80) }).safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'invalid' });
    const r = await softTests(sql, links, q.data.machineId, q.data.product);
    return { ...r, demo: process.env.HISTORIAN_DEMO === '1', links: { lims: !!links.lims, truebatch: trueBatchOn(links) }, names: await defaultSoftNames(sql, q.data.machineId) };
  });

  app.post('/api/ml/soft/train', { preHandler: requirePermission('historian.model.train') }, async (req, reply) => {
    const b = z.object({ machineId: z.number().int().positive(), product: z.string().min(1).max(80), source: z.enum(SOURCES), key: z.string().min(1).max(200),
      names: z.array(z.string().max(80)).min(1).max(12).optional() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid', problems: ['Pick a product and a lab test.'] });
    await requireActiveMachine(sql, master, b.data.machineId);
    const m = await trainSoft(sql, need(), links, { ...b.data, actor: { id: req.user!.id, fullName: req.user!.fullName } });
    return { id: m.id, version: m.version, params: m.params, ...summaryOf(m.body) };
  });

  // The soft sensors of a machine (approved: current prediction + recent record; not approved: the card only) or of a batch.
  app.get('/api/soft', { preHandler: requirePermission() }, async (req, reply) => {
    const q = z.object({ machineId: z.coerce.number().int().positive().optional(), batchId: z.coerce.number().int().positive().optional() }).safeParse(req.query);
    if (!q.success || (!q.data.machineId && !q.data.batchId)) return reply.code(400).send({ error: 'invalid' });
    let machineId = q.data.machineId;
    if (q.data.batchId) {
      const [b] = await sql<{ machine_id: number }[]>`select machine_id::int from batches where id = ${q.data.batchId}`;
      if (!b) return reply.code(404).send({ error: 'not_found' });
      machineId = b.machine_id;
    }
    const models = await sql<(ModelRow & { approved_by: string | null; approved_at: Date | null })[]>`select distinct on (m.params->>'product', m.params->>'source', m.params->>'key')
        m.*, s.signer_name as approved_by, s.signed_at as approved_at
      from models m join signatures s on s.id = m.approved_signature_id where m.kind = 'soft' and m.machine_id = ${machineId!}
      order by m.params->>'product', m.params->>'source', m.params->>'key', m.version desc`;
    const out = [];
    for (const m of models) {
      const rows = await sql<{ batchId: number; batchNo: string; start: Date; end: Date | null; at: Date; minutes: number; pred: number; lo: number; hi: number; status: string | null; inside: boolean; final: boolean; detail: unknown }[]>`
        select b.id::int as "batchId", b.batch_no as "batchNo", b.start_ts as "start", b.end_ts as "end", p.at, p.minutes, p.pred, p.lo, p.hi, p.status, p.inside, p.final, p.detail
        from soft_predictions p join batches b on b.id = p.batch_id
        where p.model_id = ${m.id} and ${q.data.batchId ? sql`b.id = ${q.data.batchId}` : sql`true`} order by b.start_ts desc limit 10`;
      if (q.data.batchId && !rows.length) continue;
      const s = summaryOf(m.body);
      out.push({ id: m.id, version: m.version, product: m.params.product, source: m.params.source, demo: !!m.params.demo, testName: m.params.testName, unit: m.params.unit,
        spec: m.params.spec, approvedBy: m.approved_by, approvedAt: m.approved_at, validation: s.validation, halfwidth: s.halfwidth,
        predictions: await predictionsWithLab(sql, links, m, rows) });
    }
    return { advisory: ADVISORY, models: out };
  });

  app.get<{ Params: { id: string } }>('/api/ml/soft/:id', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    const [m] = id ? await sql<ModelRow[]>`select * from models where id = ${id} and kind = 'soft'` : [];
    if (!m) return reply.code(404).send({ error: 'not_found' });
    return { id: m.id, version: m.version, params: m.params, ...summaryOf(m.body), advisory: ADVISORY };
  });
}

/** For the signed approval: a soft sensor must have passed its held-out validation; the summary says what is signed. */
export function softApproval(m: { version: number; params: Record<string, unknown>; body: Record<string, unknown> }) {
  const p = m.params as unknown as SoftParams;
  const v = (m.body.validation ?? {}) as { passed?: boolean; rmse?: number; r2?: number; coverage?: number; n_test?: number; rule?: string };
  const num = (x: number | undefined, d = 2) => (x == null ? '-' : x.toFixed(d));
  if (!v.passed) {
    return { refuse: `This soft sensor did not pass its held-out validation (R² ${num(v.r2)}, ${num((v.coverage ?? 0) * 100, 0)} % inside the 90 % interval; needed: ${v.rule ?? 'see ml/VALIDATION.md'}). It cannot be approved.` };
  }
  return { summary: `soft sensor v${m.version}: ${p.testName} of ${p.product} from ${p.names.join(', ')} (${p.source === 'demo' ? 'DEMO simulated lab results' : p.source === 'lims' ? 'LIMS results' : 'TrueBatch readings'}, ${p.pairs} batches); `
    + `held out ${v.n_test} batches: RMSE ${num(v.rmse)} ${p.unit}, R² ${num(v.r2)}, ${num((v.coverage ?? 0) * 100, 0)} % inside the 90 % interval; spec ${p.spec?.text ?? 'none'}. `
    + 'ADVISORY ONLY: predicted, not a release result; never used for release.' };
}
