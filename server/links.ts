import type { Sql, Tx } from './db.js';
import { isCut } from './master.js';

// Platform links (phase 2): the historian READS other products' report views with its own read-only login, one pool
// per provider (TRUEBATCH_DATABASE_URL, OPS_DATABASE_URL, LIMS_DATABASE_URL). Never a write. A view that is not there
// or not granted is skipped (null), so a site without a product still works. Every read is a read-only transaction
// with a short timeout. Text comparisons only.
//   truebatch: equipment_use_v1 (machine <-> batch <-> step), batch_fact_v1 (released), material_use_v1 (lots),
//              reading_v1 (validated in-process limits of the master batch record)
//   ops:       running_batch_v1 (the running step and expected finish of a batch)
//   lims:      coa_v1 (release decision of a batch), result_v1 (spec limits of a test)
//   logbook:   work_order_v1 (LEAD work orders planned from a maintenance recommendation, by source_ref)

export interface Source { sql: Sql; schema: string }
export interface Links { truebatch?: Source; ops?: Source; lims?: Source; logbook?: Source }

export const linkNames = (l: Links) => (Object.keys(l) as (keyof Links)[]).filter((k) => l[k]);

/** Whether a view is there and this login may read it (same check as the Deviations readers). */
export async function canRead(tx: Sql | Tx, schema: string, view: string): Promise<boolean> {
  const [r] = await tx<{ ok: boolean }[]>`
    select case when not exists (select from pg_namespace where nspname = ${schema}) then false
                when not has_schema_privilege(${schema}, 'USAGE') then false
                when to_regclass(format('%I.%I', ${schema}::text, ${view}::text)) is null then false
                else has_table_privilege(format('%I.%I', ${schema}::text, ${view}::text), 'SELECT') end as ok`;
  return !!r?.ok;
}

/** Runs a read on a provider's view: null when the link is off, the view is not readable or the connection is cut. */
async function readView<T>(src: Source | undefined, view: string, run: (tx: Tx, v: string) => Promise<T>): Promise<T | null> {
  if (!src) return null;
  try {
    let out: T | null = null;
    await src.sql.begin('read only', async (tx) => {
      await tx`set local statement_timeout = '15s'`;
      if (await canRead(tx, src.schema, view)) out = await run(tx, `"${src.schema.replace(/"/g, '')}"."${view}"`);
    });
    return out;
  } catch (e) {
    if (isCut(e)) return null;
    throw e;
  }
}

export interface EquipmentUse { batch_number: string; equipment_code: string; step: string | null; step_name: string | null; started_at: Date | null; ended_at: Date | null; product_code: string | null }

/** TrueBatch: uses of these machines (by master code) that started after `since`, with the batch's product. */
export function equipmentUses(l: Links, codes: string[], since: Date) {
  return readView(l.truebatch, 'equipment_use_v1', async (tx, v) => {
    if (!codes.length) return [] as EquipmentUse[];
    const fact = await canRead(tx, l.truebatch!.schema, 'batch_fact_v1');
    const rows = await tx.unsafe<EquipmentUse[]>(`
      select x->>'batch_number' as batch_number, x->>'equipment_code' as equipment_code, x->>'step' as step, x->>'step_name' as step_name,
        (x->>'started_at')::timestamptz as started_at, (x->>'ended_at')::timestamptz as ended_at,
        ${fact ? `(select f.product_code from "${l.truebatch!.schema}".batch_fact_v1 f where f.batch_number = x->>'batch_number' limit 1)` : 'null::text'} as product_code
      from (select to_jsonb(u) as x from ${v} u where u.equipment_code = any($1::text[]) and (u.started_at >= $2 or u.ended_at is null or u.ended_at >= $2)) r
      order by (x->>'started_at')::timestamptz limit 20000`, [codes, since]);
    return rows;
  });
}

export interface BatchFact { batch_number: string; product_code: string | null; status: string | null; released: boolean; released_at: Date | null }
/** TrueBatch: the batch facts (status, released) of these batch numbers. */
export function batchFacts(l: Links, batchNos: string[]) {
  return readView(l.truebatch, 'batch_fact_v1', async (tx, v) => (batchNos.length ? tx.unsafe<BatchFact[]>(`
    select x->>'batch_number' as batch_number, x->>'product_code' as product_code, x->>'status' as status,
      coalesce((x->>'released')::boolean, false) as released, (x->>'released_at')::timestamptz as released_at
    from (select to_jsonb(f) as x from ${v} f where f.batch_number = any($1::text[])) r`, [batchNos]) : []));
}

export interface MaterialUse { lot_number: string; material_code: string; quantity: number | null; unit: string | null; step: string | null; step_name: string | null }
/** TrueBatch: the material lots dispensed into a batch (all steps). */
export function materialUse(l: Links, batchNo: string) {
  return readView(l.truebatch, 'material_use_v1', async (tx, v) => tx.unsafe<MaterialUse[]>(`
    select x->>'lot_number' as lot_number, x->>'material_code' as material_code, (x->>'quantity')::numeric::float8 as quantity, x->>'unit' as unit,
      x->>'step' as step, x->>'step_name' as step_name
    from (select to_jsonb(m) as x from ${v} m where m.batch_number = $1) r order by x->>'step', x->>'material_code' limit 500`, [batchNo]));
}

export interface ReadingLimit { batch_number: string; field: string; parameter: string | null; unit: string | null; low_limit: number | null; high_limit: number | null; limit_of: string | null }
/** TrueBatch: the validated in-process limits of the master batch record (reading_v1) for these batches and fields. */
export function readingLimits(l: Links, batchNos: string[], keys: string[]) {
  return readView(l.truebatch, 'reading_v1', async (tx, v) => (batchNos.length && keys.length ? tx.unsafe<ReadingLimit[]>(`
    select distinct x->>'batch_number' as batch_number, coalesce(x->>'field', '') as field, x->>'parameter' as parameter, x->>'unit' as unit,
      (x->>'low_limit')::numeric::float8 as low_limit, (x->>'high_limit')::numeric::float8 as high_limit, x->>'limit_of' as limit_of
    from (select to_jsonb(r) as x from ${v} r where r.batch_number = any($1::text[]) and (r.field = any($2::text[]) or r.parameter = any($2::text[]))
      and (r.low_limit is not null or r.high_limit is not null)) q`, [batchNos, keys]) : []));
}

export interface Coa { lot_number: string; decision: string | null; purpose: string | null; coa_number: string | null; decided_at: Date | null }
/** LIMS: the certificates of analysis of these lots (a finished batch's lot number is its batch number). */
export function coas(l: Links, lots: string[]) {
  return readView(l.lims, 'coa_v1', async (tx, v) => (lots.length ? tx.unsafe<Coa[]>(`
    select x->>'lot_number' as lot_number, x->>'decision' as decision, x->>'purpose' as purpose, x->>'coa_number' as coa_number, (x->>'decided_at')::timestamptz as decided_at
    from (select to_jsonb(c) as x from ${v} c where c.lot_number = any($1::text[])) r`, [lots]) : []));
}

export interface LimsLimit { lot_number: string; key: string; limit_text: string | null; unit: string | null }
/** LIMS: the spec limit text of a test (by test key or in-process field) for these lots. */
export function limsLimits(l: Links, lots: string[], keys: string[]) {
  return readView(l.lims, 'result_v1', async (tx, v) => (lots.length && keys.length ? tx.unsafe<LimsLimit[]>(`
    select x->>'lot_number' as lot_number, case when x->>'test_key' = any($2::text[]) then x->>'test_key' else x->>'ipc_field' end as key,
      x->>'limit_text' as limit_text, x->>'unit' as unit
    from (select to_jsonb(r) as x from ${v} r where r.lot_number = any($1::text[]) and (r.test_key = any($2::text[]) or r.ipc_field = any($2::text[]))) q`, [lots, keys]) : []));
}

export interface RunningBatch { batch_number: string; product_code: string | null; stage_title: string | null; step_title: string | null; expected_finish_at: Date | null; expected_yield_percent: number | null }
/** Operations: the live step and expected finish of running batches. */
export function runningBatches(l: Links, batchNos: string[]) {
  return readView(l.ops, 'running_batch_v1', async (tx, v) => (batchNos.length ? tx.unsafe<RunningBatch[]>(`
    select x->>'batch_number' as batch_number, x->>'product_code' as product_code, x->>'stage_title' as stage_title, x->>'step_title' as step_title,
      (x->>'expected_finish_at')::timestamptz as expected_finish_at, (x->>'expected_yield_percent')::numeric::float8 as expected_yield_percent
    from (select to_jsonb(b) as x from ${v} b where b.batch_number = any($1::text[])) r`, [batchNos]) : []));
}

/** A LIMS limit text in numbers: "90.0 to 110.0 %", "NLT 80.0 %", "NMT 15.0", "95 - 105". Null when not a range. */
export function parseLimitText(s: string | null | undefined): { lo: number | null; hi: number | null } | null {
  const t = (s ?? '').replace(/,/g, '').trim();
  const num = '([-+]?\\d+(?:\\.\\d+)?)';
  let m = new RegExp(`^${num}\\s*(?:to|-|–)\\s*${num}`, 'i').exec(t);
  if (m) return { lo: Number(m[1]), hi: Number(m[2]) };
  m = new RegExp(`^(?:NLT|not less than|>=|≥)\\s*${num}`, 'i').exec(t);
  if (m) return { lo: Number(m[1]), hi: null };
  m = new RegExp(`^(?:[A-Za-z]+\\s+)?(?:NMT|not more than|<=|≤)\\s*${num}`, 'i').exec(t);
  if (m) return { lo: null, hi: Number(m[1]) };
  return null;
}

/** A release CoA decision in words: approved / rejected / none (no CoA). */
export function releaseDecision(cs: Coa[], lot: string): 'approved' | 'rejected' | 'none' {
  const mine = cs.filter((c) => c.lot_number === lot && (c.purpose ?? 'release') === 'release');
  if (mine.some((c) => /reject|fail/i.test(c.decision ?? ''))) return 'rejected';
  if (mine.some((c) => /approv|pass|accept/i.test(c.decision ?? ''))) return 'approved';
  return 'none';
}

// ------------------------------------------------------------------------------------------------- C6 soft sensors
export interface LabValue { lot: string; key: string; name: string; value: number; unit: string | null; limit_text: string | null; lo: number | null; hi: number | null; limit_of: string | null }

/** LIMS: numeric results of these lots (a finished batch's lot number is its batch number). The key of a LIMS test is
 *  its name (LIMS test keys are per template, e.g. "test-2"). Only tests whose name is `name`, when given. */
export function limsValues(l: Links, lots: string[], name?: string) {
  return readView(l.lims, 'result_v1', async (tx, v) => (lots.length ? tx.unsafe<LabValue[]>(`
    select x->>'lot_number' as lot, coalesce(x->>'test_name', x->>'test_key') as key, coalesce(x->>'test_name', x->>'test_key') as name,
      (x->>'value')::numeric::float8 as value, x->>'unit' as unit, x->>'limit_text' as limit_text, null::float8 as lo, null::float8 as hi, null::text as limit_of
    from (select to_jsonb(r) as x from ${v} r where r.lot_number = any($1::text[])) q
    where x->>'value' is not null and ($2::text is null or coalesce(x->>'test_name', x->>'test_key') = $2::text) limit 50000`, [lots, name ?? null]) : []));
}

/** TrueBatch: in-process readings of these batches (field key, e.g. "hardness"), with the master batch record limits. */
export function tbValues(l: Links, batchNos: string[], field?: string) {
  return readView(l.truebatch, 'reading_v1', async (tx, v) => (batchNos.length ? tx.unsafe<LabValue[]>(`
    select x->>'batch_number' as lot, coalesce(x->>'field', x->>'parameter') as key, coalesce(x->>'parameter', x->>'field') as name,
      (x->>'value')::numeric::float8 as value, x->>'unit' as unit, null::text as limit_text,
      (x->>'low_limit')::numeric::float8 as lo, (x->>'high_limit')::numeric::float8 as hi, x->>'limit_of' as limit_of
    from (select to_jsonb(r) as x from ${v} r where r.batch_number = any($1::text[])) q
    where x->>'value' is not null and ($2::text is null or coalesce(x->>'field', x->>'parameter') = $2::text) limit 50000`, [batchNos, field ?? null]) : []));
}

// ------------------------------------------------------------------------------------------------- R10-6 LEAD work orders
export interface LeadWorkOrder { source_ref: string; number: string; status: string | null; target_date: string | null; assigned_to_name: string | null }
/** LEAD (Logbook): the work orders planned from these sources ('historian:rec:<id>'). Null when the link is off. */
export function leadWorkOrders(l: Links, refs: string[]) {
  return readView(l.logbook, 'work_order_v1', async (tx, v) => (refs.length ? tx.unsafe<LeadWorkOrder[]>(`
    select x->>'source_ref' as source_ref, x->>'number' as number, x->>'status' as status, left(x->>'target_date', 10) as target_date,
      x->>'assigned_to_name' as assigned_to_name
    from (select to_jsonb(w) as x from ${v} w where w.source_ref = any($1::text[])) r`, [refs]) : []));
}
