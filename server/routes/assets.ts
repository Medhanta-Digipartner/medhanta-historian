import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Sql, Tx } from '../db.js';
import { audit } from '../audit.js';
import { parseId, requirePermission } from '../auth.js';
import { Refusal, machineNames, requireActiveMachine, type Master } from '../master.js';
import { signedActions } from './auth.js';
import { checkExpression } from './setup.js';

// Part B: a light asset hierarchy over master data (site -> area -> line -> machine -> component), and signed/versioned
// derived-tag formulas. Pulled not typed: a machine node maps to a historian machine; areas/lines are the only typed
// grouping (owner: grouping choices are mine). The tree feeds the plant view, alarm analytics "by area" (A5) and CPV
// "by line" (later). A derived-tag formula change is signed (reuse historian.limit.sign) only when the tag is
// GMP-bearing (a CPP, or it has signed limits); a plain engineering calc stays audited-not-signed.

const KIND_ORDER = ['site', 'area', 'line', 'machine', 'component'] as const;
type Kind = typeof KIND_ORDER[number];
const actor = (req: { user?: { id: number; fullName: string } }) => req.user ? { id: req.user.id, fullName: req.user.fullName } : null;

// A small library of ready formulas, so derived tags stay pull-not-type (the UI offers these; [X] are placeholders).
export const DERIVED_LIBRARY = [
  { key: 'dp', name: 'Differential pressure (ΔP)', expression: '[AHU-01.SupplyPressure] - [AHU-01.ReturnPressure]', unit: 'Pa' },
  { key: 'power_kw', name: 'Electrical power (kW)', expression: '[M.Voltage] * [M.Current] * 1.732 * 0.85 / 1000', unit: 'kW' },
  { key: 'running', name: 'Running (speed above a threshold)', expression: '[M.Speed] > 5', unit: '' },
  { key: 'yield_rate', name: 'Good rate (per minute)', expression: 'rate([M.GoodCount], 10)', unit: '/min' },
  { key: 'pct_of_sp', name: 'Percent of set-point', expression: '100 * [M.Value] / [M.SetPoint]', unit: '%' },
];

/** True when a derived tag's formula is GMP-bearing: it is a CPP, or it has signed limits. */
async function isGmpBearing(q: Sql | Tx, tagId: number): Promise<boolean> {
  const [r] = await q<{ gmp: boolean }[]>`
    select (t.cpp or exists (select from current_limits l where l.tag_id = t.id)) as gmp from tags t where t.id = ${tagId}`;
  return !!r?.gmp;
}

async function parentKind(q: Sql | Tx, parentId: number | null): Promise<Kind | null> {
  if (parentId == null) return null;
  const [p] = await q<{ kind: Kind }[]>`select kind from asset_nodes where id = ${parentId}`;
  if (!p) throw new Refusal('Unknown parent node.');
  return p.kind;
}

function checkPlacement(kind: Kind, parent: Kind | null) {
  if (kind === 'component' && parent == null) throw new Refusal('A component must sit under a machine or a component.');
  if (parent != null && KIND_ORDER.indexOf(parent) >= KIND_ORDER.indexOf(kind)) {
    throw new Refusal(`A ${kind} cannot sit under a ${parent}.`);
  }
}

export function assetRoutes(app: FastifyInstance, sql: Sql, master: Master) {
  // The whole tree (flat, with parent_id); machine nodes carry their master-data code/name; tag counts per node.
  app.get('/api/assets', { preHandler: requirePermission() }, async () => {
    const nodes = await sql<{ id: number; parentId: number | null; kind: Kind; machineId: number | null; label: string; sort: number; version: number }[]>`
      select id::int, parent_id::int as "parentId", kind, machine_id::int as "machineId", label, sort, version from asset_nodes order by sort, id`;
    const machineIds = nodes.filter((n) => n.machineId).map((n) => n.machineId!);
    const names = machineIds.length ? await machineNames(sql, master, machineIds) : new Map();
    const counts = await sql<{ nodeId: number; tags: number }[]>`
      select n.id::int as "nodeId",
        (select count(*)::int from tags t where t.active and (t.asset_node_id = n.id or (n.machine_id is not null and t.machine_id = n.machine_id))) as tags
      from asset_nodes n`;
    const countBy = new Map(counts.map((c) => [c.nodeId, c.tags]));
    return nodes.map((n) => ({ ...n, machine: n.machineId ? names.get(n.machineId) ?? null : null, tags: countBy.get(n.id) ?? 0 }));
  });

  app.post('/api/assets', { preHandler: requirePermission('historian.tag.edit') }, async (req, reply) => {
    const b = z.object({ kind: z.enum(KIND_ORDER), parentId: z.number().int().positive().nullable().default(null),
      machineId: z.number().int().positive().nullable().default(null), label: z.string().trim().min(1).max(80).optional(),
      sort: z.number().int().min(0).max(100000).default(0) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid', problems: b.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    const d = b.data;
    return sql.begin(async (tx) => {
      checkPlacement(d.kind, await parentKind(tx, d.parentId));
      let label = d.label;
      if (d.kind === 'machine') {
        if (!d.machineId) throw new Refusal('A machine node needs a machine.');
        await requireActiveMachine(tx, master, d.machineId);
        const m = (await machineNames(tx, master, [d.machineId])).get(d.machineId);
        label = label ?? (m ? `${m.code}${m.name ? ` ${m.name}` : ''}` : `Machine ${d.machineId}`);
      } else if (d.machineId) throw new Refusal('Only a machine node maps to a machine.');
      if (!label) throw new Refusal('Give a label for the node.');
      const [row] = await tx<{ id: number }[]>`insert into asset_nodes (parent_id, kind, machine_id, label, sort, created_by)
        values (${d.parentId}, ${d.kind}, ${d.machineId}, ${label}, ${d.sort}, ${req.user!.id}) returning id::int`;
      await audit(tx, { actor: actor(req), action: 'asset.add', objectType: 'asset', objectId: row!.id, new: { kind: d.kind, parentId: d.parentId, machineId: d.machineId, label } });
      return { id: row!.id };
    }).catch((e: { code?: string }) => {
      if (e.code === '23505') throw new Refusal('That machine is already in the asset tree.');
      throw e;
    });
  });

  app.patch<{ Params: { id: string } }>('/api/assets/:id', { preHandler: requirePermission('historian.tag.edit') }, async (req, reply) => {
    const id = parseId(req.params.id);
    const b = z.object({ label: z.string().trim().min(1).max(80).optional(), parentId: z.number().int().positive().nullable().optional(),
      sort: z.number().int().min(0).max(100000).optional(), reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!id || !b.success) return reply.code(400).send({ error: 'invalid', problems: ['Give a reason for the change (3+ characters).'] });
    const d = b.data;
    return sql.begin(async (tx) => {
      const [old] = await tx<{ kind: Kind; parent_id: number | null; label: string; sort: number }[]>`
        select kind, parent_id::int, label, sort from asset_nodes where id = ${id} for update`;
      if (!old) return reply.code(404).send({ error: 'not_found' });
      if (d.parentId !== undefined) {
        if (d.parentId === id) throw new Refusal('A node cannot be its own parent.');
        checkPlacement(old.kind, await parentKind(tx, d.parentId));
        // no cycle: the new parent must not be a descendant of this node
        const [cyc] = await tx<{ bad: boolean }[]>`
          with recursive down as (select id from asset_nodes where id = ${id} union all select a.id from asset_nodes a join down on a.parent_id = down.id)
          select exists (select from down where id = ${d.parentId}) as bad`;
        if (cyc?.bad) throw new Refusal('That move would make a loop in the tree.');
      }
      const next = { parent_id: d.parentId === undefined ? old.parent_id : d.parentId, label: d.label ?? old.label, sort: d.sort ?? old.sort };
      await tx`update asset_nodes set parent_id = ${next.parent_id}, label = ${next.label}, sort = ${next.sort}, version = version + 1 where id = ${id}`;
      await audit(tx, { actor: actor(req), action: 'asset.change', objectType: 'asset', objectId: id, old, new: next, reason: d.reason });
      return { ok: true };
    });
  });

  // ---------------------------------------------------------------- derived tags
  app.get('/api/derived/library', { preHandler: requirePermission() }, async () => DERIVED_LIBRARY);

  // Create an asset-scoped derived (calculated) tag. A GMP-bearing one (cpp) still has its first formula recorded in
  // the version history; later formula changes need a signature.
  app.post('/api/derived', { preHandler: requirePermission('historian.tag.edit') }, async (req, reply) => {
    const b = z.object({ name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}$/), expression: z.string().min(1).max(500),
      unit: z.string().max(40).default(''), description: z.string().max(300).default(''), machineId: z.number().int().positive().nullable().default(null),
      assetNodeId: z.number().int().positive().nullable().default(null), group: z.string().max(60).default(''), cpp: z.boolean().default(false),
      specTestKey: z.string().max(80).nullable().default(null), scanMs: z.number().int().min(1000).max(3600000).default(10000) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid', problems: b.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    const d = b.data;
    return sql.begin(async (tx) => {
      await requireActiveMachine(tx, master, d.machineId);
      if (d.assetNodeId) { const [n] = await tx`select id from asset_nodes where id = ${d.assetNodeId}`; if (!n) throw new Refusal('Unknown asset node.'); }
      const uses = await checkExpression(tx, d.expression, d.name);
      const [t] = await tx<{ id: number }[]>`insert into tags (name, kind, expression, machine_id, asset_node_id, tag_group, description, unit, scan_ms, cpp, spec_test_key)
        values (${d.name}, 'calc', ${d.expression}, ${d.machineId}, ${d.assetNodeId}, ${d.group}, ${d.description}, ${d.unit}, ${d.scanMs}, ${d.cpp}, ${d.specTestKey}) returning id`;
      await tx`insert into derived_tag_versions (tag_id, version, expression, reason, created_by_name) values (${t!.id}, 1, ${d.expression}, 'created', ${req.user!.fullName})`;
      await audit(tx, { actor: actor(req), action: 'derived.add', objectType: 'tag', objectId: t!.id, new: { ...d, uses, version: 1 } });
      return { id: t!.id };
    });
  });

  app.get<{ Params: { id: string } }>('/api/derived/:id/versions', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    if (!id) return reply.code(400).send({ error: 'invalid' });
    return sql`select version, expression, signature_id::int as "signatureId", reason, created_at as "createdAt", created_by_name as "createdBy"
      from derived_tag_versions where tag_id = ${id} order by version desc`;
  });

  // A GMP-bearing derived tag's formula is changed with an e-signature (reuse historian.limit.sign): a new version row
  // records the signature, and the live expression is updated in the same transaction.
  const formulaBody = z.object({ tagId: z.number().int().positive(), expression: z.string().min(1).max(500) });
  signedActions.set('derived.formula', {
    permission: 'historian.limit.sign',
    meaning: 'Approved derived-tag formula',
    objectType: 'tag',
    async prepare(q, payload) {
      const p = formulaBody.parse(payload);
      const [t] = await q<{ name: string; kind: string; expression: string | null }[]>`select name, kind, expression from tags where id = ${p.tagId}`;
      if (!t) throw new Refusal('Unknown tag.');
      if (t.kind !== 'calc') throw new Refusal('Only a derived (calculated) tag has a formula.');
      if (!(await isGmpBearing(q, p.tagId))) throw new Refusal('This derived tag is not GMP-bearing; change its formula on the tag screen (no signature needed).');
      if (p.expression === t.expression) throw new Refusal('The formula is unchanged.');
      await checkExpression(q, p.expression, t.name);
      return { objectId: String(p.tagId), content: { tag: t.name, from: t.expression, to: p.expression },
        summary: `${t.name}: formula -> ${p.expression}` };
    },
    async apply(tx, user, payload, signatureId) {
      const p = formulaBody.parse(payload);
      await checkExpression(tx, p.expression);
      const [v] = await tx<{ version: number }[]>`
        insert into derived_tag_versions (tag_id, version, expression, signature_id, reason, created_by_name)
        select ${p.tagId}, coalesce(max(version), 0) + 1, ${p.expression}, ${signatureId}, 'formula change', ${user.fullName}
        from derived_tag_versions where tag_id = ${p.tagId} returning version`;
      await tx`update tags set expression = ${p.expression}, version = version + 1 where id = ${p.tagId}`;
      return { version: v!.version };
    },
  });
}
