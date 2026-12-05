import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Sql, Tx } from '../db.js';
import { audit } from '../audit.js';
import { parseId, requirePermission } from '../auth.js';
import { Refusal, requireActiveMachine, type Master } from '../master.js';
import { MlOff, type MlClient } from '../ml.js';
import { machineData, machineEvents, machineTags, shortName } from '../mldata.js';
import { signedActions } from './auth.js';
import { lastPartChange } from '../maintenance.js';
import { editionsOn, trueBatchOn, type Links } from '../links.js';
import { releaseState } from '../context.js';
import { softApproval, summaryOf } from '../soft.js';

// ML in the app: train (engineer), approve with an e-signature (QA), then the scoring jobs use it (server/mljobs.ts).
// Models are JSON in the models table, versioned; nothing is used for findings before approval.
//   importance: "these tags matter for this machine" with a reason each
//   mspc:       anomaly model (PCA T²/SPE + contributions; Isolation Forest as second opinion)
//   pdm:        a watched wear signal (threshold from engineering, trend + remaining life from the data)
//   golden:     golden batch from the best batches (DTW + bands)

const DAY = 86400_000;
// Per-machine defaults found in the validation (ml/VALIDATION.md): detrending helps slowly drifting utilities.
export const DETREND_DAYS_FOR = (sim: 'press' | 'ahu' | 'pump' | null) => (sim === 'ahu' || sim === 'pump' ? 7 : 0);
/** Which drawing and defaults fit a machine, from its master-data type (or code): press, ahu, pump. */
export const simKind = (type: string | null, code = ''): 'press' | 'ahu' | 'pump' | null =>
  /press|compress/i.test(type ?? '') || /CMP|PRESS/i.test(code) ? 'press'
    : /AHU|air handl/i.test(type ?? '') || /AHU/i.test(code) ? 'ahu'
    : /pump|water/i.test(type ?? '') || /PMP|PUMP|PWS/i.test(code) ? 'pump' : null;

type ModelRow = { id: number; machine_id: number; kind: string; version: number; params: Record<string, unknown>; body: Record<string, unknown>; approved_signature_id: number | null };

export async function storeModel(tx: Tx | Sql, m: { machineId: number; kind: string; params: unknown; body: unknown; from?: Date; to?: Date; userId: number | null }) {
  const [r] = await tx<{ id: number; version: number }[]>`
    insert into models (machine_id, kind, version, params, body, trained_from, trained_to, created_by)
    select ${m.machineId}, ${m.kind}, coalesce(max(version), 0) + 1, ${tx.json(m.params as never)}, ${tx.json(m.body as never)},
      ${m.from ?? null}, ${m.to ?? null}, ${m.userId}
    from models where machine_id = ${m.machineId} and kind = ${m.kind} returning id::int, version`;
  return r!;
}

export async function machineType(sql: Sql, master: Master, machineId: number) {
  const [row] = await sql<{ item_id: string }[]>`select item_id::text from machines where id = ${machineId}`;
  if (!row) throw new Refusal('Unknown machine.');
  const [m] = await master.equipment([row.item_id]);
  return m?.type ?? '';
}

export function mlRoutes(app: FastifyInstance, sql: Sql, master: Master, ml?: MlClient, links: Links = {}) {
  const need = () => { if (!ml) throw new MlOff(); return ml; };
  const actor = (u: { id: number; fullName: string }) => ({ id: u.id, fullName: u.fullName });

  app.get('/api/ml/status', { preHandler: requirePermission() }, async () => {
    if (!ml) return { ok: false, problems: [new MlOff().message] };
    try { await ml.call('/health', {}, 5000); } catch { /* GET-only health: treat a reachable worker as up */ }
    return { ok: true };
  });

  app.get('/api/models', { preHandler: requirePermission() }, async (req) => {
    const q = z.object({ machineId: z.coerce.number().int().optional() }).parse(req.query);
    return sql`select m.id::int, m.machine_id::int as "machineId", m.kind, m.version, m.params, m.trained_from as "from", m.trained_to as "to",
        m.created_at as "createdAt", u.full_name as "createdBy", m.approved_signature_id::int as "approvedSignatureId",
        s.signer_name as "approvedBy", s.signed_at as "approvedAt",
        case when m.kind = 'importance' then m.body else null end as "importance",
        case when m.kind = 'mspc' then jsonb_build_object('names', m.body->'names', 'groups', (select jsonb_agg(k) from jsonb_object_keys(m.body->'models') k)) else null end as "summary",
        case when m.kind = 'soft' then m.body else null end as "softBody"
      from models m left join users u on u.id = m.created_by left join signatures s on s.id = m.approved_signature_id
      where ${q.machineId ? sql`m.machine_id = ${q.machineId}` : sql`true`} order by m.machine_id, m.kind, m.version desc`
      .then((rows) => rows.map(({ softBody, ...r }) => (softBody ? { ...r, soft: summaryOf(softBody as Record<string, unknown>) } : r)));
  });

  // ---------------------------------------------------------------- important tags
  app.post('/api/ml/importance', { preHandler: requirePermission('historian.model.train') }, async (req, reply) => {
    const b = z.object({ machineId: z.number().int().positive(), days: z.number().int().min(3).max(120).default(30) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid' });
    await requireActiveMachine(sql, master, b.data.machineId);
    const to = new Date();
    const from = new Date(to.getTime() - b.data.days * DAY);
    const d = await machineData(sql, b.data.machineId, from, to, 300);
    if (d.t.length < 100) throw new Refusal('Not enough history yet (need about a day of data).');
    const events = await machineEvents(sql, b.data.machineId, from, to);
    const r = await need().call<{ tags: { tag: string; score: number; parts: unknown; reason: string }[]; model_auc: number | null }>(
      '/importance', { t: d.t, tags: d.tags, running: d.running, events, top: 10 });
    const body = { ...r, tags: r.tags.map((x) => ({ ...x, tagId: d.names[x.tag] ?? null })), events: events.length,
      stops: events.filter((e) => e.kind === 'stop').length, alarms: events.filter((e) => e.kind === 'alarm').length };
    const m = await storeModel(sql, { machineId: b.data.machineId, kind: 'importance', params: { days: b.data.days }, body, from, to, userId: req.user!.id });
    return { ...m, ...body };
  });

  // ---------------------------------------------------------------- anomaly model
  app.post('/api/ml/mspc/train', { preHandler: requirePermission('historian.model.train') }, async (req, reply) => {
    const b = z.object({ machineId: z.number().int().positive(), from: z.coerce.date(), to: z.coerce.date(),
      exclude: z.array(z.tuple([z.coerce.date(), z.coerce.date()])).max(50).default([]) }).safeParse(req.body);
    if (!b.success || b.data.to <= b.data.from) return reply.code(400).send({ error: 'invalid', problems: ['Pick a normal period (from < to).'] });
    const d0 = b.data;
    if (d0.to.getTime() - d0.from.getTime() < 3 * DAY) throw new Refusal('Pick at least 3 days of normal running.');
    await requireActiveMachine(sql, master, d0.machineId);
    const type = await machineType(sql, master, d0.machineId);
    const detrend = DETREND_DAYS_FOR(simKind(type));
    // detrending needs the week before the fit period
    const d = await machineData(sql, d0.machineId, new Date(d0.from.getTime() - detrend * DAY), d0.to, 300);
    const groups = await productGroups(sql, d0.machineId, d.t);
    const body = await need().call('/mspc/fit', {
      t: d.t, tags: d.tags, running: d.running, names: Object.keys(d.tags), step: 300, detrend_days: detrend,
      good: [d0.from.getTime() / 1000, d0.to.getTime() / 1000], exclude: d0.exclude.map(([a, e]) => [a.getTime() / 1000, e.getTime() / 1000]),
      ...(groups ? { groups } : {}),
    });
    const m = await sql.begin(async (tx) => {
      const r = await storeModel(tx, { machineId: d0.machineId, kind: 'mspc', params: { detrendDays: detrend, step: 300, names: d.names, byProduct: !!groups, exclude: d0.exclude },
        body, from: d0.from, to: d0.to, userId: req.user!.id });
      await audit(tx, { actor: actor(req.user!), action: 'model.train', objectType: 'model', objectId: r.id, new: { kind: 'mspc', machineId: d0.machineId, from: d0.from, to: d0.to } });
      return r;
    });
    return { ...m, body };
  });

  app.get<{ Params: { id: string } }>('/api/ml/mspc/:id/score', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    const q = z.object({ from: z.coerce.date(), to: z.coerce.date(), at: z.coerce.number().optional() }).safeParse(req.query);
    if (!id || !q.success) return reply.code(400).send({ error: 'invalid' });
    const [m] = await sql<ModelRow[]>`select * from models where id = ${id} and kind = 'mspc'`;
    if (!m) return reply.code(404).send({ error: 'not_found' });
    return scoreMspc(sql, need(), m, q.data.from, q.data.to, q.data.at);
  });

  // ---------------------------------------------------------------- wear watch (PdM)
  app.post('/api/ml/pdm/watch', { preHandler: requirePermission('historian.model.train') }, async (req, reply) => {
    const b = z.object({ tagId: z.number().int().positive(), threshold: z.number().nullable().default(null), thresholdRel: z.number().positive().nullable().default(null),
      direction: z.enum(['up', 'down']).default('up'), stat: z.enum(['median', 'cv']).default('median'), covariates: z.array(z.number().int()).max(3).default([]),
      warnDays: z.number().min(0.5).max(60).default(7), alarmDays: z.number().min(0.1).max(30).default(2),
      mode: z.string().regex(/^[a-z][a-z0-9_]{1,30}$/).optional() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid', problems: b.error.issues.map((i) => i.message) });
    if ((b.data.threshold == null) === (b.data.thresholdRel == null)) throw new Refusal('Give a failure threshold: a value, or a % rise over normal.');
    const [t] = await sql<{ machine_id: number | null; name: string }[]>`select machine_id::int, name from tags where id = ${b.data.tagId} and data_type = 'number'`;
    if (!t?.machine_id) throw new Refusal('Pick a numeric tag of a machine.');
    await requireActiveMachine(sql, master, t.machine_id);
    const r = await sql.begin(async (tx) => {
      const params = { ...b.data, tag: shortName(t.name) };
      const m = await storeModel(tx, { machineId: t.machine_id!, kind: 'pdm', params, body: { watch: true }, userId: req.user!.id });
      await audit(tx, { actor: actor(req.user!), action: 'model.train', objectType: 'model', objectId: m.id, new: { kind: 'pdm', ...params } });
      return m;
    });
    return r;
  });

  app.get<{ Params: { id: string } }>('/api/ml/pdm/:id', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    const [m] = id ? await sql<ModelRow[]>`select * from models where id = ${id} and kind = 'pdm'` : [];
    if (!m) return reply.code(404).send({ error: 'not_found' });
    return analyzePdm(sql, need(), m);
  });

  // ---------------------------------------------------------------- golden batch
  app.post('/api/ml/golden/train', { preHandler: requirePermission('historian.model.train') }, async (req, reply) => {
    const b = z.object({ machineId: z.number().int().positive(), best: z.array(z.number().int()).min(3).max(60),
      names: z.array(z.string()).max(12).optional() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid', problems: ['Pick at least 3 best batches.'] });
    await requireActiveMachine(sql, master, b.data.machineId);
    const bs = await sql<{ id: number; start: number; end: number; product: string; batch_no: string }[]>`
      select id::int, extract(epoch from start_ts)::float8 as start, extract(epoch from end_ts)::float8 as end, product, batch_no from batches
      where id = any(${b.data.best}) and machine_id = ${b.data.machineId} and end_ts is not null order by start_ts`;
    if (bs.length < 3) throw new Refusal('Pick at least 3 finished batches of this machine.');
    const products = [...new Set(bs.map((x) => x.product))];
    if (products.length > 1) throw new Refusal('Pick batches of one product (a golden batch is per product).');
    // C3: with TrueBatch linked, a golden batch is made of QA-released batches (with an approved release CoA when LIMS
    // is linked). Only when fewer than 3 such batches exist may an engineer pick others; the model says so.
    const selection = await goldenSelection(sql, links, b.data.machineId, products[0]!, bs.map((x) => ({ id: x.id, batchNo: x.batch_no })));
    if (selection.refuse) throw new Refusal(selection.refuse);
    const names = b.data.names ?? (await defaultGoldenNames(sql, b.data.machineId));
    const body = await goldenFitFor(sql, need(), b.data.machineId, bs, names);
    return sql.begin(async (tx) => {
      const m = await storeModel(tx, { machineId: b.data.machineId, kind: 'golden',
        params: { product: products[0], best: bs.map((x) => x.id), bestBatchNos: bs.map((x) => x.batch_no), names, selection: selection.record }, body, userId: req.user!.id });
      await audit(tx, { actor: actor(req.user!), action: 'model.train', objectType: 'model', objectId: m.id,
        new: { kind: 'golden', product: products[0], best: bs.map((x) => x.batch_no), selection: selection.record } });
      return m;
    });
  });

  // C3: the finished batches of a product with their QA state (released in TrueBatch, release CoA in LIMS).
  app.get('/api/ml/golden/candidates', { preHandler: requirePermission() }, async (req, reply) => {
    const q = z.object({ machineId: z.coerce.number().int().positive(), product: z.string().max(80) }).safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'invalid' });
    const bs = await sql<{ id: number; batchNo: string; source: string; edition: string | null; start: Date; end: Date }[]>`select id::int, batch_no as "batchNo", source, edition, start_ts as "start", end_ts as "end"
      from batches where machine_id = ${q.data.machineId} and product = ${q.data.product} and end_ts is not null order by start_ts desc limit 60`;
    const rs = await releaseState(links, [...new Set(bs.map((x) => x.batchNo))], bs.map((x) => x.edition));
    const rows = bs.map((x) => ({ ...x, qa: rs?.get(x.batchNo) ?? null }));
    const eligible = rows.filter((x) => x.qa?.eligible).length;
    return { linked: { truebatch: trueBatchOn(links), editions: editionsOn(links), lims: !!links.lims }, rows, eligible,
      rule: !rs ? 'TrueBatch is not linked: pick the best batches yourself (good yield, good results).'
        : eligible >= 3 ? `Only QA-released batches${links.lims ? ' with an approved release CoA' : ''} can be picked.`
        : `Fewer than 3 QA-released batches${links.lims ? ' with an approved release CoA' : ''}: you may pick others; the golden batch will say so.` };
  });

  app.get<{ Params: { id: string; batch: string } }>('/api/ml/golden/:id/batch/:batch', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    const bid = parseId(req.params.batch);
    const [m] = id ? await sql<ModelRow[]>`select * from models where id = ${id} and kind = 'golden'` : [];
    if (!m || !bid) return reply.code(404).send({ error: 'not_found' });
    return scoreGolden(sql, need(), m, bid);
  });

  // ---------------------------------------------------------------- approval (signed)
  signedActions.set('model.approve', {
    permission: 'historian.model.approve',
    meaning: 'Approved ML model for use',
    objectType: 'model',
    async prepare(q, payload) {
      const p = z.object({ modelId: z.number().int().positive() }).parse(payload);
      const [m] = await q<ModelRow[]>`select * from models where id = ${p.modelId}`;
      if (!m) throw new Refusal('Unknown model.');
      if (m.approved_signature_id) throw new Refusal('This model is already approved.');
      if (m.kind === 'importance') throw new Refusal('A tag ranking is information only; it needs no approval.');
      // C6: a soft sensor is approved only after it passed its held-out validation, and the signature says it is advisory
      const soft = m.kind === 'soft' ? softApproval(m) : null;
      if (soft?.refuse) throw new Refusal(soft.refuse);
      if (soft) return { objectId: String(m.id), content: { kind: m.kind, version: m.version, machineId: m.machine_id, params: m.params, body: m.body }, summary: soft.summary! };
      return { objectId: String(m.id), content: { kind: m.kind, version: m.version, machineId: m.machine_id, params: m.params, body: m.body },
        summary: m.kind === 'golden' ? `golden batch v${m.version} of ${String(m.params.product)} from batches ${((m.params.bestBatchNos ?? m.params.best) as unknown[]).join(', ')}${
          (m.params.selection as { note?: string } | undefined)?.note ? ` (${(m.params.selection as { note: string }).note})` : ''}`
          : `${m.kind} model v${m.version} for machine ${m.machine_id}` };
    },
    async apply(tx, _u, payload, signatureId) {
      const p = z.object({ modelId: z.number().int().positive() }).parse(payload);
      await tx`update models set approved_signature_id = ${signatureId} where id = ${p.modelId} and approved_signature_id is null`;
      return { ok: true };
    },
  });
}

// ------------------------------------------------------------------------------------------------- shared helpers
/** C3: checks a golden-batch pick against the QA state of the batches (see /api/ml/golden/candidates). */
export async function goldenSelection(sql: Sql, links: Links, machineId: number, product: string, picked: { id: number; batchNo: string }[]) {
  const bs = await sql<{ batch_no: string; edition: string | null }[]>`select distinct batch_no, edition from batches where machine_id = ${machineId} and product = ${product} and end_ts is not null`;
  const all = [...new Set(bs.map((r) => r.batch_no))];
  const rs = await releaseState(links, all, bs.map((r) => r.edition));
  if (!rs) return { refuse: null, record: { rule: 'engineer pick', note: 'TrueBatch not linked: engineer pick' } };
  const eligible = all.filter((no) => rs.get(no)?.eligible);
  const bad = picked.filter((p) => !rs.get(p.batchNo)?.eligible).map((p) => p.batchNo);
  const what = links.lims ? 'QA-released with an approved release CoA' : 'QA-released';
  if (eligible.length >= 3 && bad.length) return { refuse: `Pick only batches that are ${what}. Not: ${bad.join(', ')}.`, record: null };
  return { refuse: null, record: bad.length
    ? { rule: 'engineer pick', note: `only ${eligible.length} batch(es) ${what}; not ${what}: ${bad.join(', ')}`, notReleased: bad }
    : { rule: 'qa-released', note: `all ${what}`, coa: !!links.lims } };
}

/** Product per 5-min window for machines with batches (press): one MSPC model per product. */
export async function productGroups(sql: Sql, machineId: number, t: number[]): Promise<string[] | null> {
  const bs = await sql<{ s: number; e: number | null; product: string }[]>`
    select extract(epoch from start_ts)::float8 as s, extract(epoch from end_ts)::float8 as e, product from batches
    where machine_id = ${machineId} and product <> '' order by start_ts`;
  if (!bs.length) return null;
  let i = 0;
  let cur = '';
  return t.map((x) => {
    while (i < bs.length && bs[i]!.s <= x) { cur = bs[i]!.product; i++; }
    const last = bs[i - 1];
    return last && (last.e == null || x < last.e) ? cur : '';
  });
}

export async function scoreMspc(sql: Sql, ml: MlClient, m: ModelRow, from: Date, to: Date, at?: number) {
  const detrend = Number(m.params.detrendDays ?? 0);
  const d = await machineData(sql, m.machine_id, new Date(from.getTime() - detrend * DAY), to, 300, (m.body.names as string[]));
  if (!d.t.length) return { t: [], t2: [], spe: [], alarm: [], episodes: [] };
  const groups = m.params.byProduct ? await productGroups(sql, m.machine_id, d.t) : null;
  return ml.call<{ t: number[]; t2: (number | null)[]; spe: (number | null)[]; alarm: number[]; episodes: { start: number; end: number; top?: string[] }[];
    contributions?: unknown; t2_limit: Record<string, number>; spe_limit: Record<string, number> }>('/mspc/score', {
    model: m.body, t: d.t, tags: d.tags, running: d.running, since: from.getTime() / 1000, ...(groups ? { groups } : {}),
    ...(at != null ? { contributions_at: at } : {}), use_iforest: false,
  });
}

// Last analysis of each wear watch: the job refreshes it every 10 min; the screens read it (no worker call per view).
const pdmCache = new Map<number, { at: number; r: unknown }>();
export async function analyzePdm(sql: Sql, ml: MlClient, m: ModelRow, fresh = false) {
  const c = pdmCache.get(m.id);
  if (!fresh && c && Date.now() - c.at < 15 * 60_000) return c.r;
  const r = await analyzePdmNow(sql, ml, m);
  pdmCache.set(m.id, { at: Date.now(), r });
  return r;
}
async function analyzePdmNow(sql: Sql, ml: MlClient, m: ModelRow) {
  const p = m.params as { tagId: number; tag: string; threshold: number | null; thresholdRel: number | null; direction: string; stat: string;
    covariates: number[]; warnDays: number; alarmDays: number };
  const to = new Date();
  const from = new Date(to.getTime() - 60 * DAY);
  const cov = p.covariates?.length ? (await sql<{ name: string }[]>`select name from tags where id = any(${p.covariates})`).map((r) => shortName(r.name)) : [];
  const d = await machineData(sql, m.machine_id, from, to, 600, [p.tag, ...cov]);
  if (!d.tags[p.tag]) return { status: 'insufficient_data' };
  const resetAfter = await lastPartChange(sql, m.id);
  return ml.call('/pdm', {
    ...(resetAfter ? { reset_after: resetAfter } : {}),
    t: d.t, tags: d.tags, running: d.running, signal: p.tag, covariates: cov, threshold: p.threshold, threshold_rel: p.thresholdRel,
    direction: p.direction, stat: p.stat, warn_days: p.warnDays, alarm_days: p.alarmDays, series_days: 30,
  });
}

async function defaultGoldenNames(sql: Sql, machineId: number) {
  const tags = await machineTags(sql, machineId);
  const pref = ['MainForce', 'TabletWeight', 'EjectionForce', 'TurretSpeed'];
  const names = tags.filter((t) => t.kind === 'source' && pref.includes(shortName(t.name))).map((t) => shortName(t.name));
  return names.length ? names : tags.filter((t) => t.kind === 'source' && !t.role).slice(0, 4).map((t) => shortName(t.name));
}

async function batchData(sql: Sql, machineId: number, start: number, end: number, names: string[]) {
  return machineData(sql, machineId, new Date(start * 1000), new Date(end * 1000), 60, names);
}

export async function goldenFitFor(sql: Sql, ml: MlClient, machineId: number, bs: { id: number; start: number; end: number }[], names: string[]) {
  // one request with the batches' data concatenated (the worker cuts profiles by batch start/end)
  const t: number[] = [];
  const tags: Record<string, (number | null)[]> = Object.fromEntries(names.map((n) => [n, []]));
  const running: (number | null)[] = [];
  for (const b of bs) {
    const d = await batchData(sql, machineId, b.start, b.end, names);
    t.push(...d.t);
    for (const n of names) tags[n]!.push(...(d.tags[n] ?? d.t.map(() => null)));
    running.push(...(d.running ?? d.t.map(() => 1)));
  }
  return ml.call('/golden/fit', { t, tags, running, names, batches: bs.map((b) => ({ id: String(b.id), start: b.start, end: b.end })), best: bs.map((b) => String(b.id)) });
}

export async function scoreGolden(sql: Sql, ml: MlClient, m: ModelRow, batchId: number) {
  const [b] = await sql<{ start: number; end: number | null; batch_no: string; product: string }[]>`
    select extract(epoch from start_ts)::float8 as start, extract(epoch from end_ts)::float8 as end, batch_no, product from batches where id = ${batchId}`;
  if (!b) throw new Refusal('Unknown batch.');
  const names = m.params.names as string[];
  const end = b.end ?? Date.now() / 1000;
  const d = await batchData(sql, m.machine_id, b.start, end, names);
  if (d.t.length < 10) return { batch: b, score: null, problems: ['Too little data in this batch yet.'] };
  const score = await ml.call('/golden/score', { model: m.body, t: d.t, tags: d.tags, running: d.running, start: b.start, end: b.end ?? undefined });
  return { batch: b, score, names, product: m.params.product };
}
