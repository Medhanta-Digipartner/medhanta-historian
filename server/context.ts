import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Sql, Tx } from './db.js';
import { parseId, requirePermission } from './auth.js';
import { productNames, type Master } from './master.js';
import { batchFacts, coas, editionsOn, equipmentUses, linkNames, materialUse, releaseDecision, runningBatches, trueBatchOn, type EquipmentUse, type Links } from './links.js';

// C1 batch context (phase 2). Batches come from TrueBatch when linked: its equipment use says which batch used which
// machine (by master code), at which step, from when to when. The machine's own batch-id tag path stays (a site without
// TrueBatch, or a PLC that carries the batch number). Every trend window, alarm and finding can then say which batch,
// product and step was running; the batch page adds the material lots (TrueBatch) and the running step and expected
// finish (Operations), read live. Read-only: the historian never writes to TrueBatch or Operations.
// TrueBatch has editions (Tablets, Capsules, Injectables), each its own product and database: every linked edition is
// read, and a batch keeps the edition it came from (batches.edition), so its lots, release state and limits are read
// from that edition.

const DAY = 86400_000;

/** Opens, extends and closes batches (and their steps) from TrueBatch's equipment use. Returns rows changed. */
export async function runBatchesFromTrueBatch(sql: Sql, master: Master, links: Links, now = Date.now()): Promise<number> {
  if (!trueBatchOn(links)) return 0;
  const maps = await sql<{ id: number; item_id: string }[]>`select id::int, item_id::text from machines`;
  if (!maps.length) return 0;
  const items = await master.equipment(maps.map((m) => m.item_id));
  const byCode = new Map(items.map((i) => [i.code, maps.find((m) => m.item_id === i.itemId)!.id]));
  // per edition (one linked later starts with its own 60 days): first time the last 60 days; then from 2 days before
  // the newest batch known (late rows, open batches)
  const uses: EquipmentUse[] = [];
  let read = false;
  for (const e of editionsOn(links)) {
    const [last] = await sql<{ at: Date | null }[]>`select max(start_ts) as at from batches where source = 'truebatch' and edition = ${e}`;
    const [open] = await sql<{ at: Date | null }[]>`select min(start_ts) as at from batches where source = 'truebatch' and edition = ${e} and end_ts is null`;
    const since = new Date(Math.min(last?.at ? last.at.getTime() - 2 * DAY : now - 60 * DAY, open?.at?.getTime() ?? Infinity));
    const rows = await equipmentUses(links, [...byCode.keys()], since, [e]);
    if (rows) { read = true; uses.push(...rows); }
  }
  if (!read) return 0;
  // one batch per machine and batch number: from the first use to the last end (open while a use is open)
  const groups = new Map<string, { machineId: number; batchNo: string; product: string; edition: string | null; start: Date; end: Date | null; steps: typeof uses }>();
  for (const u of uses) {
    const machineId = byCode.get(u.equipment_code);
    if (!machineId || !u.started_at || !u.batch_number) continue;
    const key = `${machineId}|${u.batch_number}`;
    const g = groups.get(key);
    if (!g) { groups.set(key, { machineId, batchNo: u.batch_number, product: u.product_code ?? '', edition: u.edition ?? null, start: u.started_at, end: u.ended_at, steps: [u] }); continue; }
    if (u.started_at < g.start) g.start = u.started_at;
    g.end = g.end == null || u.ended_at == null ? null : u.ended_at > g.end ? u.ended_at : g.end;
    g.steps.push(u);
  }
  let n = 0;
  for (const g of groups.values()) {
    await sql.begin(async (tx) => {
      const [b] = await tx<{ id: number; start_ts: Date; end_ts: Date | null; product: string; edition: string | null }[]>`
        select id::int, start_ts, end_ts, product, edition from batches where machine_id = ${g.machineId} and batch_no = ${g.batchNo} and source = 'truebatch' for update`;
      let id: number;
      if (!b) {
        const [r] = await tx<{ id: number }[]>`insert into batches (machine_id, batch_no, product, start_ts, end_ts, source, edition)
          values (${g.machineId}, ${g.batchNo}, ${g.product}, ${g.start}, ${g.end}, 'truebatch', ${g.edition}) returning id::int`;
        id = r!.id; n++;
      } else {
        id = b.id;
        if (b.start_ts.getTime() !== g.start.getTime() || (b.end_ts?.getTime() ?? null) !== (g.end?.getTime() ?? null) || (g.product && b.product !== g.product)
          || (!b.edition && g.edition)) {
          await tx`update batches set start_ts = ${g.start}, end_ts = ${g.end}, product = ${g.product || b.product}, edition = ${b.edition ?? g.edition} where id = ${id}`;
          n++;
        }
      }
      for (const s of g.steps) {
        await tx`insert into batch_steps (batch_id, step, step_name, start_ts, end_ts)
          values (${id}, ${s.step ?? ''}, ${s.step_name ?? ''}, ${s.started_at!}, ${s.ended_at})
          on conflict (batch_id, step, start_ts) do update set end_ts = excluded.end_ts, step_name = excluded.step_name
          where batch_steps.end_ts is distinct from excluded.end_ts or batch_steps.step_name <> excluded.step_name`;
      }
    });
  }
  return n;
}

export interface BatchAt { batchId: number; batchNo: string; product: string; source: string; edition: string | null; step: string | null; stepName: string | null; start: Date; end: Date | null }

/** The batch (and step) running on a machine at a time: TrueBatch's first, else the batch-id tag's. */
export async function batchAt(q: Sql | Tx, machineId: number, at: Date): Promise<BatchAt | null> {
  const [b] = await q<{ id: number; batch_no: string; product: string; source: string; edition: string | null; start_ts: Date; end_ts: Date | null }[]>`
    select id::int, batch_no, product, source, edition, start_ts, end_ts from batches
    where machine_id = ${machineId} and start_ts <= ${at} and (end_ts is null or end_ts > ${at})
    order by (source = 'truebatch') desc, start_ts desc limit 1`;
  if (!b) return null;
  const [s] = await q<{ step: string; step_name: string }[]>`select step, step_name from batch_steps
    where batch_id = ${b.id} and start_ts <= ${at} and (end_ts is null or end_ts > ${at}) order by start_ts desc limit 1`;
  return { batchId: b.id, batchNo: b.batch_no, product: b.product, source: b.source, edition: b.edition, step: s?.step || null, stepName: s?.step_name || null, start: b.start_ts, end: b.end_ts };
}

/** C3: which finished batches are QA-released (TrueBatch) and have an approved release CoA (LIMS). Null: no link.
 *  `editions`: the TrueBatch editions the batches come from (default: every linked edition). */
export async function releaseState(links: Links, batchNos: string[], editions?: readonly (string | null)[]) {
  if (!trueBatchOn(links)) return null;
  const facts = await batchFacts(links, batchNos, editions);
  if (!facts) return null;
  const cs = links.lims ? await coas(links, batchNos) : null;
  return new Map(batchNos.map((no) => {
    const f = facts.find((x) => x.batch_number === no);
    const coa = cs ? releaseDecision(cs, no) : null;
    return [no, { known: !!f, edition: f?.edition ?? null, released: !!f?.released, status: f?.status ?? null, coa, eligible: !!f?.released && (coa === null || coa === 'approved') }];
  }));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function contextRoutes(app: FastifyInstance, sql: Sql, master: Master, links: Links) {
  // C7 scan at the machine: a QR label carries <historian>/m/<master equipment id> (the same id the Logbook label
  // carries). The page signs in through core like any other (the app returns to it after sign-in) and opens the
  // machine's live page, or says the equipment is not monitored here. No token: the equipment id is not a secret.
  app.get<{ Params: { itemId: string } }>('/m/:itemId', async (req, reply) => {
    if (!UUID.test(req.params.itemId)) return reply.code(404).type('text/plain').send('Not a Medhanta equipment id.');
    return reply.redirect(`/#/m/${req.params.itemId.toLowerCase()}`);
  });
  app.get<{ Params: { itemId: string } }>('/api/machines/by-item/:itemId', { preHandler: requirePermission() }, async (req, reply) => {
    if (!UUID.test(req.params.itemId)) return reply.code(400).send({ error: 'invalid' });
    const [m] = await sql<{ id: number }[]>`select id::int from machines where item_id = ${req.params.itemId}`;
    let eq: { code: string; name: string } | null = null;
    try { const [e] = await master.equipment([req.params.itemId]); eq = e ? { code: e.code, name: e.name } : null; } catch { /* master data off */ }
    return { machineId: m?.id ?? null, equipment: eq };
  });

  app.get('/api/links', { preHandler: requirePermission() }, async () => {
    const on = linkNames(links);
    return { truebatch: trueBatchOn(links), editions: editionsOn(links), ops: on.includes('ops'), lims: on.includes('lims') };
  });

  // Batches and steps in a time window of a machine (trend strip, alarm and finding context).
  app.get('/api/context', { preHandler: requirePermission() }, async (req, reply) => {
    const q = z.object({ machineId: z.coerce.number().int().positive(), from: z.coerce.date(), to: z.coerce.date() }).safeParse(req.query);
    if (!q.success || q.data.to <= q.data.from) return reply.code(400).send({ error: 'invalid' });
    const bs = await sql<{ id: number; batchNo: string; product: string; source: string; edition: string | null; start: Date; end: Date | null }[]>`
      select id::int, batch_no as "batchNo", product, source, edition, start_ts as "start", end_ts as "end" from batches
      where machine_id = ${q.data.machineId} and start_ts < ${q.data.to} and coalesce(end_ts, now()) > ${q.data.from} order by start_ts limit 200`;
    const steps = bs.length ? await sql`select batch_id::int as "batchId", step, step_name as "stepName", start_ts as "start", end_ts as "end"
      from batch_steps where batch_id = any(${bs.map((b) => b.id)}) order by start_ts` : [];
    return { batches: bs, steps };
  });

  // One batch with everything around it: steps, material lots (TrueBatch), release + CoA, running step (Operations).
  app.get<{ Params: { id: string } }>('/api/batches/:id/context', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    const [b] = id ? await sql<{ id: number; machineId: number; batchNo: string; product: string; source: string; edition: string | null; start: Date; end: Date | null }[]>`
      select id::int, machine_id::int as "machineId", batch_no as "batchNo", product, source, edition, start_ts as "start", end_ts as "end" from batches where id = ${id}` : [];
    if (!b) return reply.code(404).send({ error: 'not_found' });
    const steps = await sql`select step, step_name as "stepName", start_ts as "start", end_ts as "end" from batch_steps where batch_id = ${b.id} order by start_ts`;
    const names = await productNames(master, [b.product]);
    const out: Record<string, unknown> = { batch: { ...b, productName: names.get(b.product) ?? null }, steps, links: linkNames(links) };
    if (trueBatchOn(links)) {
      out.materials = await materialUse(links, b.batchNo, b.edition);
      const rs = await releaseState(links, [b.batchNo], [b.edition]);
      out.release = rs?.get(b.batchNo) ?? null;
    }
    if (links.ops && !b.end) out.running = (await runningBatches(links, [b.batchNo]))?.[0] ?? null;
    const [alarms] = await sql<{ n: number; action: number }[]>`select count(*)::int as n, count(*) filter (where a.level = 'action')::int as action
      from alarms a join tags t on t.id = a.tag_id where t.machine_id = ${b.machineId} and a.start_ts >= ${b.start} and a.start_ts < coalesce(${b.end}, now())`;
    out.alarms = alarms;
    return out;
  });
}
