import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Sql, Tx } from '../db.js';
import { audit, auditNames, valueNames, type AuditRef } from '../audit.js';
import { parseId, requirePermission } from '../auth.js';
import { Refusal, machineNames, requireActiveMachine, type Master } from '../master.js';
import { hashKey, newCollectorKey } from './edge.js';
import { signedActions } from './auth.js';
import { ExprError, inputs, parse } from '../../shared/expr.js';
import { parseRegisterMap } from '../../shared/registers.js';

// Set-up: machines (from master data), collectors, connections (+ browse), tags (from browse, never typed), calculated
// tags, limits (signed). Every change is audited in its own transaction.

const actor = (req: { user?: { id: number; fullName: string } }) => req.user ? { id: req.user.id, fullName: req.user.fullName } : null;
const TAG_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}$/;
const ROLES = ['', 'run', 'speed', 'good_count', 'reject_count', 'batch_id', 'product', 'state'] as const;

export const connectionBody = z.object({
  collectorId: z.number().int().positive(),
  name: z.string().trim().min(1).max(60),
  kind: z.enum(['opcua', 'modbus', 'mqtt']),
  endpoint: z.string().trim().min(3).max(300),
  machineId: z.number().int().positive().nullable().default(null),
  settings: z.object({
    publish_ms: z.number().int().min(100).max(60000).optional(),
    unit: z.number().int().min(0).max(255).optional(),
    poll_ms: z.number().int().min(250).max(600000).optional(),
    register_csv: z.string().max(200000).optional(),
    heartbeat: z.string().max(100).optional(),
    topic: z.string().max(200).optional(),
    format: z.enum(['sparkplug', 'json']).optional(),
  }).default({}),
});

function endpointOk(kind: string, ep: string) {
  if (kind === 'opcua') return /^opc\.tcp:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/.*)?$/.test(ep);
  return /^(modbus:\/\/|mqtt:\/\/)?[A-Za-z0-9.-]+(:\d{1,5})?$/.test(ep);
}

/** Connection settings as stored: a Modbus register map is parsed and checked here (read functions only). */
function storedSettings(kind: string, s: z.infer<typeof connectionBody>['settings']) {
  if (kind === 'modbus') {
    if (!s.register_csv) throw new Refusal('A Modbus connection needs its register map (CSV).');
    let map;
    try {
      map = parseRegisterMap(s.register_csv);
    } catch (e) {
      throw new Refusal((e as Error).message);
    }
    if (s.heartbeat && !map.some((e) => e.name === s.heartbeat)) throw new Refusal(`Heartbeat register "${s.heartbeat}" is not in the map.`);
    return { unit: s.unit ?? 1, poll_ms: s.poll_ms ?? 2000, map, ...(s.heartbeat ? { heartbeat: s.heartbeat } : {}) };
  }
  if (kind === 'mqtt') return { topic: s.topic ?? 'spBv1.0/#', format: s.format ?? 'sparkplug' };
  return { publish_ms: s.publish_ms ?? 1000 };
}

export async function checkExpression(q: Sql | Tx, expression: string, selfName?: string) {
  let ast;
  try {
    ast = parse(expression);
  } catch (e) {
    if (e instanceof ExprError) throw new Refusal(`Expression: ${e.message}`);
    throw e;
  }
  const names = [...inputs(ast)];
  if (!names.length) throw new Refusal('Expression: use at least one tag, like [PRESS-01.MainForce].');
  if (selfName && names.includes(selfName)) throw new Refusal('Expression: a tag cannot use itself.');
  const found = await q<{ name: string; kind: string; data_type: string }[]>`select name, kind, data_type from tags where name = any(${names}) and active`;
  const missing = names.filter((n) => !found.some((f) => f.name === n));
  if (missing.length) throw new Refusal(`Expression: unknown tag ${missing.map((m) => `[${m}]`).join(', ')}.`);
  if (found.some((f) => f.data_type === 'text')) throw new Refusal('Expression: text tags cannot be used in a calculation.');
  if (found.some((f) => f.kind === 'calc')) throw new Refusal('Expression: use source tags only (no calculated tag inside another).');
  return names;
}

const limitsBody = z.object({
  tagId: z.number().int().positive(),
  alertLo: z.number().nullable(), alertHi: z.number().nullable(),
  actionLo: z.number().nullable(), actionHi: z.number().nullable(),
  delayS: z.number().int().min(0).max(86400).default(0),
});

export function setupRoutes(app: FastifyInstance, sql: Sql, master: Master) {
  // ---------------------------------------------------------------- machines (master data)
  app.get('/api/master/equipment', { preHandler: requirePermission('historian.connection.edit', 'historian.tag.edit') }, async () => {
    const used = new Set((await sql<{ item_id: string }[]>`select item_id::text from machines`).map((r) => r.item_id));
    return (await master.equipment()).filter((e) => e.active).map((e) => ({ ...e, used: used.has(e.itemId) }));
  });
  app.get('/api/machines', { preHandler: requirePermission() }, async () => {
    const names = await machineNames(sql, master);
    const counts = await sql<{ machine_id: number; tags: number; alarms: number; findings: number }[]>`
      select m.id::int as machine_id,
        (select count(*)::int from tags t where t.machine_id = m.id and t.active) as tags,
        (select count(*)::int from alarms a join tags t on t.id = a.tag_id where t.machine_id = m.id and a.end_ts is null) as alarms,
        (select count(*)::int from findings f where f.machine_id = m.id and f.closed_at is null) as findings
      from machines m`;
    return [...names.values()].map((m) => ({ ...m, ...(counts.find((c) => c.machine_id === m.id) ?? {}) }))
      .sort((a, b) => a.code.localeCompare(b.code));
  });
  app.post('/api/machines', { preHandler: requirePermission('historian.connection.edit', 'historian.tag.edit') }, async (req, reply) => {
    const b = z.object({ itemId: z.string().uuid() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid' });
    const [m] = await master.equipment([b.data.itemId]);
    if (!m) throw new Refusal('This machine is not in master data.');
    if (!m.active) throw new Refusal(`Machine ${m.code} is not active in master data.`);
    return sql.begin(async (tx) => {
      const [row] = await tx<{ id: number }[]>`insert into machines (item_id, created_by) values (${m.itemId}, ${req.user!.id}) returning id::int`;
      await audit(tx, { actor: actor(req), action: 'machine.add', objectType: 'machine', objectId: row!.id, new: { itemId: m.itemId, code: m.code, name: m.name, version: m.version } });
      return { id: row!.id };
    });
  });

  // ---------------------------------------------------------------- collectors
  app.get('/api/collectors', { preHandler: requirePermission() }, async () => sql`
    select c.id::int, c.name, c.active, s.seen_at as "seenAt", s.version, s.buffer_rows::int as "bufferRows", s.buffer_oldest as "bufferOldest",
      (s.seen_at > now() - interval '45 seconds') as online
    from collectors c left join collector_status s on s.collector_id = c.id order by c.name`);
  app.post('/api/collectors', { preHandler: requirePermission('historian.connection.edit') }, async (req, reply) => {
    const b = z.object({ name: z.string().regex(/^[A-Za-z0-9._-]{2,40}$/) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid', problems: ['Name: 2-40 letters, digits, dot, dash or underscore.'] });
    const key = newCollectorKey();
    return sql.begin(async (tx) => {
      const [c] = await tx<{ id: number }[]>`insert into collectors (name, key_hash) values (${b.data.name}, ${hashKey(key)}) returning id::int`;
      await audit(tx, { actor: actor(req), action: 'collector.add', objectType: 'collector', objectId: c!.id, new: { name: b.data.name } });
      // The key is shown once; only its hash is kept.
      return { id: c!.id, name: b.data.name, key, hint: `COLLECTOR_NAME=${b.data.name} COLLECTOR_KEY=<key> python -m edge.collector` };
    });
  });

  // ---------------------------------------------------------------- connections
  app.get('/api/connections', { preHandler: requirePermission() }, async () => sql`
    select c.id::int, c.collector_id::int as "collectorId", c.name, c.kind, c.endpoint, c.machine_id::int as "machineId", c.active, c.version,
      c.settings - 'map' as settings, jsonb_array_length(coalesce(c.settings->'map', '[]')) as "registers",
      s.state, s.since, s.last_error as "lastError", s.last_value_at as "lastValueAt", s.detail,
      (select count(*)::int from tags t where t.connection_id = c.id and t.active) as tags,
      (select max(ts) from samples x where x.tag_id in (select id from tags t where t.connection_id = c.id) and x.ts > now() - interval '1 day') as "lastSample"
    from connections c left join connection_status s on s.connection_id = c.id order by c.name`);

  app.post('/api/connections', { preHandler: requirePermission('historian.connection.edit') }, async (req, reply) => {
    const b = connectionBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid', problems: b.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    const d = b.data;
    if (!endpointOk(d.kind, d.endpoint)) throw new Refusal(d.kind === 'opcua' ? 'Address like opc.tcp://host:4840/path' : 'Address like host:port');
    const settings = storedSettings(d.kind, d.settings);
    return sql.begin(async (tx) => {
      await requireActiveMachine(tx, master, d.machineId);
      const [c] = await tx<{ id: number }[]>`insert into connections (collector_id, name, kind, endpoint, settings, machine_id)
        values (${d.collectorId}, ${d.name}, ${d.kind}, ${d.endpoint}, ${tx.json(settings as never)}, ${d.machineId}) returning id::int`;
      await audit(tx, { actor: actor(req), action: 'connection.add', objectType: 'connection', objectId: c!.id, new: { ...d, settings } });
      return { id: c!.id };
    });
  });

  app.patch<{ Params: { id: string } }>('/api/connections/:id', { preHandler: requirePermission('historian.connection.edit') }, async (req, reply) => {
    const id = parseId(req.params.id);
    const b = connectionBody.partial().extend({ active: z.boolean().optional(), reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!id || !b.success) return reply.code(400).send({ error: 'invalid', problems: ['Give a reason for the change.'] });
    return sql.begin(async (tx) => {
      const [old] = await tx<{ kind: string; name: string; endpoint: string; settings: Record<string, unknown>; machine_id: number | null; active: boolean }[]>`
        select kind, name, endpoint, settings, machine_id::int, active from connections where id = ${id} for update`;
      if (!old) return reply.code(404).send({ error: 'not_found' });
      const d = b.data;
      if (d.endpoint && !endpointOk(old.kind, d.endpoint)) throw new Refusal('Address is not valid.');
      if (d.machineId !== undefined) await requireActiveMachine(tx, master, d.machineId);
      const settings = d.settings ? storedSettings(old.kind, d.settings) : old.settings;
      const next = { name: d.name ?? old.name, endpoint: d.endpoint ?? old.endpoint, settings, machine_id: d.machineId === undefined ? old.machine_id : d.machineId,
        active: d.active ?? old.active };
      await tx`update connections set name = ${next.name}, endpoint = ${next.endpoint}, settings = ${tx.json(settings as never)},
        machine_id = ${next.machine_id}, active = ${next.active}, version = version + 1 where id = ${id}`;
      await audit(tx, { actor: actor(req), action: 'connection.change', objectType: 'connection', objectId: id, old, new: next, reason: d.reason });
      return { ok: true };
    });
  });

  // Browse: the collector does it (it is near the machine) and posts the list; the screen polls for it.
  app.post<{ Params: { id: string } }>('/api/connections/:id/browse', { preHandler: requirePermission('historian.connection.edit', 'historian.tag.edit') }, async (req, reply) => {
    const id = parseId(req.params.id);
    if (!id) return reply.code(400).send({ error: 'invalid' });
    const [j] = await sql<{ id: number }[]>`insert into browse_jobs (connection_id, requested_by) select ${id}, ${req.user!.id}
      where exists (select from connections where id = ${id} and active) returning id::int`;
    if (!j) return reply.code(404).send({ error: 'not_found' });
    return { jobId: j.id };
  });
  app.get<{ Params: { id: string } }>('/api/browse/:id', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    const [j] = id ? await sql<{ connection_id: number; done_at: Date | null; error: string | null; result: { ref: string }[] | null; age: number }[]>`
      select connection_id::int, done_at, error, result, extract(epoch from now() - requested_at)::int as age from browse_jobs where id = ${id}` : [];
    if (!j) return reply.code(404).send({ error: 'not_found' });
    if (!j.done_at) return { done: false, waited: j.age, problems: j.age > 30 ? ['The collector has not answered yet. Is it running?'] : [] };
    const existing = await sql<{ source_ref: string; name: string }[]>`select source_ref, name from tags where connection_id = ${j.connection_id}`;
    const have = new Map(existing.map((e) => [e.source_ref, e.name]));
    return { done: true, error: j.error, items: (j.result ?? []).map((it) => ({ ...it, tag: have.get(it.ref) ?? null })) };
  });

  // ---------------------------------------------------------------- tags
  app.get('/api/tags', { preHandler: requirePermission() }, async (req) => {
    const q = z.object({ machineId: z.coerce.number().int().optional() }).parse(req.query);
    return sql`
      select t.id, t.name, t.connection_id::int as "connectionId", t.source_ref as "sourceRef", t.machine_id::int as "machineId",
        t.tag_group as "group", t.description, t.unit, t.data_type as "dataType", t.kind, t.expression, t.scan_ms as "scanMs",
        t.deadband, t.deadband_pct as "deadbandPct", t.raw_days as "rawDays", t.role, t.active, t.version,
        l.version as "limitVersion", l.alert_lo as "alertLo", l.alert_hi as "alertHi", l.action_lo as "actionLo", l.action_hi as "actionHi",
        l.delay_s as "delayS", l.signature_id::int as "limitSignatureId",
        last.ts as "lastTs", last.value as "lastValue", last.text_value as "lastText", last.quality as "lastQuality"
      from tags t
      left join current_limits l on l.tag_id = t.id
      left join lateral (select ts, value, text_value, quality from samples s where s.tag_id = t.id and s.ts > now() - interval '2 days'
                         order by ts desc limit 1) last on true
      where ${q.machineId ? sql`t.machine_id = ${q.machineId}` : sql`true`}
      order by t.name`;
  });

  // Import from a browse result: names come from the machine + the browse name (pull, don't type).
  app.post('/api/tags/import', { preHandler: requirePermission('historian.tag.edit') }, async (req, reply) => {
    const b = z.object({
      connectionId: z.number().int().positive(), machineId: z.number().int().positive().nullable().default(null), group: z.string().max(60).default(''),
      prefix: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,40}$/).optional(),
      scanMs: z.number().int().min(250).max(3600000).default(5000),
      items: z.array(z.object({ ref: z.string().min(1).max(300), name: z.string().min(1).max(200), unit: z.string().max(40).default(''),
        dataType: z.enum(['number', 'bool', 'text']).default('number'), description: z.string().max(300).default('') })).min(1).max(2000),
    }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid', problems: b.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    const d = b.data;
    return sql.begin(async (tx) => {
      const [conn] = await tx<{ machine_id: number | null }[]>`select machine_id::int from connections where id = ${d.connectionId}`;
      if (!conn) throw new Refusal('Unknown connection.');
      const machineId = d.machineId ?? conn.machine_id;
      await requireActiveMachine(tx, master, machineId);
      let prefix = d.prefix;
      if (!prefix && machineId) prefix = (await machineNames(tx, master, [machineId])).get(machineId)?.code;
      prefix = prefix?.replace(/[.:]+$/, '');                  // "EQ-01." + "Speed" is EQ-01.Speed, not EQ-01..Speed
      const made: { id: number; name: string }[] = [];
      for (const it of d.items) {
        const base = it.name.replace(/[^A-Za-z0-9_.:-]+/g, '_').replace(/^[^A-Za-z0-9]+/, '').slice(0, 60) || 'tag';
        const name = prefix ? `${prefix}.${base}` : base;
        if (!TAG_NAME.test(name)) throw new Refusal(`Tag name ${name} is not allowed.`);
        const [t] = await tx<{ id: number }[]>`
          insert into tags (name, connection_id, source_ref, machine_id, tag_group, description, unit, data_type, scan_ms)
          values (${name}, ${d.connectionId}, ${it.ref}, ${machineId}, ${d.group}, ${it.description}, ${it.unit}, ${it.dataType}, ${d.scanMs})
          on conflict do nothing returning id`;
        if (t) made.push({ id: t.id, name });
      }
      await audit(tx, { actor: actor(req), action: 'tag.import', objectType: 'connection', objectId: d.connectionId, new: { machineId, tags: made } });
      return { created: made.length, tags: made };
    });
  });

  app.post('/api/tags/calc', { preHandler: requirePermission('historian.tag.edit') }, async (req, reply) => {
    const b = z.object({ name: z.string().regex(TAG_NAME), expression: z.string().min(1).max(500), unit: z.string().max(40).default(''),
      description: z.string().max(300).default(''), machineId: z.number().int().positive().nullable().default(null), group: z.string().max(60).default(''),
      scanMs: z.number().int().min(1000).max(3600000).default(10000) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid', problems: b.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    const d = b.data;
    return sql.begin(async (tx) => {
      await requireActiveMachine(tx, master, d.machineId);
      const uses = await checkExpression(tx, d.expression, d.name);
      const [t] = await tx<{ id: number }[]>`insert into tags (name, kind, expression, machine_id, tag_group, description, unit, scan_ms)
        values (${d.name}, 'calc', ${d.expression}, ${d.machineId}, ${d.group}, ${d.description}, ${d.unit}, ${d.scanMs}) returning id`;
      await audit(tx, { actor: actor(req), action: 'tag.calc.add', objectType: 'tag', objectId: t!.id, new: { ...d, uses } });
      return { id: t!.id };
    });
  });

  app.post('/api/tags/check-expression', { preHandler: requirePermission('historian.tag.edit') }, async (req) => {
    const b = z.object({ expression: z.string().max(500) }).parse(req.body);
    try {
      return { ok: true, uses: await checkExpression(sql, b.expression) };
    } catch (e) {
      return { ok: false, problems: [(e as Error).message] };
    }
  });

  app.patch<{ Params: { id: string } }>('/api/tags/:id', { preHandler: requirePermission('historian.tag.edit') }, async (req, reply) => {
    const id = parseId(req.params.id);
    const b = z.object({
      machineId: z.number().int().positive().nullable().optional(), group: z.string().max(60).optional(), description: z.string().max(300).optional(),
      unit: z.string().max(40).optional(), scanMs: z.number().int().min(250).max(3600000).optional(), deadband: z.number().min(0).optional(),
      deadbandPct: z.boolean().optional(), rawDays: z.number().int().min(7).max(3650).optional(), role: z.enum(ROLES).optional(),
      expression: z.string().min(1).max(500).optional(), active: z.boolean().optional(),
      assetNodeId: z.number().int().positive().nullable().optional(), cpp: z.boolean().optional(), specTestKey: z.string().max(80).nullable().optional(),
      reason: z.string().trim().min(3).max(300),
    }).safeParse(req.body);
    if (!id || !b.success) return reply.code(400).send({ error: 'invalid', problems: ['Give a reason for the change (3+ characters).'] });
    const d = b.data;
    return sql.begin(async (tx) => {
      const [old] = await tx<Record<string, unknown>[]>`select name, machine_id::int, tag_group, description, unit, scan_ms, deadband, deadband_pct,
        raw_days, role, expression, kind, active, asset_node_id::int, cpp, spec_test_key from tags where id = ${id} for update`;
      if (!old) return reply.code(404).send({ error: 'not_found' });
      if (d.machineId !== undefined) await requireActiveMachine(tx, master, d.machineId);
      if (d.assetNodeId != null) { const [n] = await tx`select id from asset_nodes where id = ${d.assetNodeId}`; if (!n) throw new Refusal('Unknown asset node.'); }
      if (d.expression !== undefined) {
        if (old.kind !== 'calc') throw new Refusal('Only a calculated tag has an expression.');
        // A GMP-bearing derived tag (a CPP, or one with signed limits) changes its formula only with an e-signature.
        const [g] = await tx<{ gmp: boolean }[]>`select (cpp or exists (select from current_limits l where l.tag_id = ${id})) as gmp from tags where id = ${id}`;
        if (g?.gmp) throw new Refusal('This derived tag is GMP-bearing: change its formula with a signature (derived.formula).');
        await checkExpression(tx, d.expression, old.name as string);
      }
      const next = {
        machine_id: d.machineId === undefined ? old.machine_id : d.machineId, tag_group: d.group ?? old.tag_group, description: d.description ?? old.description,
        unit: d.unit ?? old.unit, scan_ms: d.scanMs ?? old.scan_ms, deadband: d.deadband ?? old.deadband, deadband_pct: d.deadbandPct ?? old.deadband_pct,
        raw_days: d.rawDays ?? old.raw_days, role: d.role ?? old.role, expression: d.expression ?? old.expression, active: d.active ?? old.active,
        asset_node_id: d.assetNodeId === undefined ? old.asset_node_id : d.assetNodeId, cpp: d.cpp ?? old.cpp,
        spec_test_key: d.specTestKey === undefined ? old.spec_test_key : d.specTestKey,
      };
      await tx`update tags set machine_id = ${next.machine_id as number | null}, tag_group = ${next.tag_group as string}, description = ${next.description as string},
        unit = ${next.unit as string}, scan_ms = ${next.scan_ms as number}, deadband = ${next.deadband as number}, deadband_pct = ${next.deadband_pct as boolean},
        raw_days = ${next.raw_days as number}, role = ${next.role as string}, expression = ${next.expression as string | null}, active = ${next.active as boolean},
        asset_node_id = ${next.asset_node_id as number | null}, cpp = ${next.cpp as boolean}, spec_test_key = ${next.spec_test_key as string | null},
        version = version + 1 where id = ${id}`;
      await audit(tx, { actor: actor(req), action: 'tag.change', objectType: 'tag', objectId: id, old, new: next, reason: d.reason });
      return { ok: true };
    });
  });

  // Limits: a new signed version (GMP: the limits decide excursions and deviations).
  signedActions.set('limits.set', {
    permission: 'historian.limit.sign',
    meaning: 'Approved tag limits',
    objectType: 'tag',
    async prepare(q, payload) {
      const p = limitsBody.parse(payload);
      const [t] = await q<{ name: string; unit: string; data_type: string }[]>`select name, unit, data_type from tags where id = ${p.tagId}`;
      if (!t) throw new Refusal('Unknown tag.');
      if (t.data_type === 'text') throw new Refusal('A text tag has no limits.');
      const ok = (lo: number | null, hi: number | null) => lo == null || hi == null || lo < hi;
      if (!ok(p.alertLo, p.alertHi) || !ok(p.actionLo, p.actionHi)) throw new Refusal('Low limit must be below high limit.');
      if ((p.actionLo != null && p.alertLo != null && p.alertLo < p.actionLo) || (p.actionHi != null && p.alertHi != null && p.alertHi > p.actionHi)) {
        throw new Refusal('Alert limits must sit inside action limits.');
      }
      const f = (v: number | null) => (v == null ? '-' : String(v));
      return { objectId: String(p.tagId), content: { tag: t.name, ...p },
        summary: `${t.name}: action ${f(p.actionLo)} .. ${f(p.actionHi)}, alert ${f(p.alertLo)} .. ${f(p.alertHi)} ${t.unit}, delay ${p.delayS} s` };
    },
    async apply(tx, _user, payload, signatureId) {
      const p = limitsBody.parse(payload);
      const [v] = await tx<{ version: number }[]>`
        insert into tag_limits (tag_id, version, alert_lo, alert_hi, action_lo, action_hi, delay_s, signature_id)
        select ${p.tagId}, coalesce(max(version), 0) + 1, ${p.alertLo}, ${p.alertHi}, ${p.actionLo}, ${p.actionHi}, ${p.delayS}, ${signatureId}
        from tag_limits where tag_id = ${p.tagId} returning version`;
      return { version: v!.version };
    },
  });

  app.get('/api/audit', { preHandler: requirePermission('historian.audit.read') }, async (req) => {
    const q = z.object({ objectType: z.string().max(40).optional(), objectId: z.string().max(40).optional(), limit: z.coerce.number().int().min(1).max(1000).default(200) }).parse(req.query);
    const rows = await sql<(AuditRef & { action: string })[]>`select a.id::int, a.at, a.actor_name as "actor", a.action, a.object_type as "objectType", a.object_id as "objectId", a.old_value as "old",
      a.new_value as "new", a.reason,
      -- a maintenance row's failure mode by its name (the audit row keeps the key)
      case when a.object_type = 'maintenance' and a.new_value ? 'mode' then
        (select f.name from failure_modes f where f.key = a.new_value->>'mode' order by f.version desc limit 1) end as "modeName"
      from audit_log a
      where ${q.objectType ? sql`a.object_type = ${q.objectType}` : sql`true`} and ${q.objectId ? sql`a.object_id = ${q.objectId}` : sql`true`}
      order by a.id desc limit ${q.limit}`;
    // Names for the object and for ids inside the change (display only; the rows keep their ids).
    const names = await auditNames(sql, master, rows);
    return rows.map((r) => ({ ...r, objectName: names.objects.get(`${r.objectType}:${r.objectId}`) ?? null, names: valueNames(names, r) }));
  });
  app.get('/api/signatures', { preHandler: requirePermission('historian.audit.read') }, async () => {
    const rows = await sql<AuditRef[]>`select id::int, signed_at as "signedAt", signer_name as "signer", meaning, object_type as "objectType", object_id as "objectId", reason,
        content_hash as "hash" from signatures order by id desc limit 500`;
    const names = await auditNames(sql, master, rows);
    return rows.map((r) => ({ ...r, objectName: names.objects.get(`${r.objectType}:${r.objectId}`) ?? null }));
  });
}
