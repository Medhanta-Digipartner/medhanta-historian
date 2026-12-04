import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Sql, Tx } from './db.js';
import { audit } from './audit.js';
import { parseId, requirePermission } from './auth.js';
import { Refusal, machineNames, type Master } from './master.js';
import { leadWorkOrders, type Links } from './links.js';

/** Admin / system accounts (by login or name, PostgreSQL regex): not offered as maintenance people. */
export const ADMIN_LOGIN = 'admin|^root$|^system|^svc[._-]|^service[._-]';
export const ADMIN_NAME = '\\madmin|\\msystem\\M';

/** Active employees holding any Historian right, from the platform identity views (report.employee_v1 +
 *  report.permission_grant_v1), without admin / system accounts. null when not linked or not readable. */
export async function identityPeople(id: Sql | undefined, schema = 'report'): Promise<{ id: string; name: string }[] | null> {
  if (!id) return null;
  try {
    return await id.unsafe<{ id: string; name: string }[]>(`select e.id::text, e.full_name as name from ${schema}.employee_v1 e
      where e.active and e.login !~* $1 and e.full_name !~* $2
        and exists (select from ${schema}.permission_grant_v1 g where g.employee_id = e.id and g.product = 'historian')
      order by e.full_name`, [ADMIN_LOGIN, ADMIN_NAME]);
  } catch {
    return null;
  }
}

// Predictive maintenance recommendations from the wear watches: WHAT (failure-mode library), BY WHEN (remaining life
// minus a safety margin, moved earlier to a planned stop when one comes first), PRIORITY (status + days left), WHY
// (the evidence) and the EFFECT if ignored (unplanned stop, estimated loss from the machine's own run rate).
// One open recommendation per watch; people plan it, mark it done (a part change restarts the wear trend) or dismiss
// it with a reason. A recommendation whose watch shows the part was changed by itself is closed as "resolved".

export interface PdmResult {
  status: string; rul_days?: number | null; rul_range_days?: (number | null)[] | null; rate_days?: number | null; onset?: number | null; threshold?: number | null;
  baseline?: { median?: number } | null; current?: number | null; progress?: number | null; series_corrected?: boolean; reset_at?: number | null; note?: string; series?: { t: number[]; value: (number | null)[] };
}
type Watch = { id: number; machine_id: number; params: Record<string, unknown> };

/** The failure mode a watch belongs to: set on the watch, else guessed from its signal. */
export function modeOf(params: Record<string, unknown>): string {
  if (typeof params.mode === 'string' && params.mode) return params.mode;
  const tag = String(params.tag ?? '');
  return /vib|bearing/i.test(tag) ? 'bearing' : /eject|punch/i.test(tag) ? 'punch' : /filter/i.test(tag) ? 'filter' : 'generic';
}

/** Priority from the watch status and the days left (urgent: act now; high: this week; medium: within ~2 weeks). */
export function priorityOf(status: string, rul: number | null | undefined): 'low' | 'medium' | 'high' | 'urgent' {
  if (status === 'alarm' || (rul != null && rul <= 2)) return 'urgent';
  if (status === 'warn' || (rul != null && rul <= 7)) return 'high';
  if (rul != null && rul <= 14) return 'medium';
  return 'low';
}

/** Days left for the plan: 0 (due now, overdue) once the value is at or past the failure threshold (100 % of the way),
 *  whatever the trend fit says; else the analysis' estimate. */
export function remainingDays(rulDays: number | null | undefined, progressPct: number | null): number | null {
  if (progressPct != null && progressPct >= 100) return 0;
  return rulDays ?? null;
}

/** Do it by: remaining life minus a safety margin of 30 % (at least 2 days); without an estimate, within 14 days. */
export function dueOf(rul: number | null | undefined, now = Date.now()): Date {
  const days = rul == null ? 14 : Math.max(0, Math.min(rul * 0.7, rul - 2));
  return new Date(now + days * 86400_000);
}

/** The next planned stop of a machine with batches: the expected end of the running batch (typical batch length). */
async function nextPlannedStop(sql: Sql | Tx, machineId: number): Promise<Date | null> {
  const [r] = await sql<{ start: Date | null; typical: number | null }[]>`
    select (select start_ts from batches where machine_id = ${machineId} and end_ts is null order by start_ts desc limit 1) as start,
      (select percentile_cont(0.5) within group (order by extract(epoch from end_ts - start_ts)) from
        (select start_ts, end_ts from batches where machine_id = ${machineId} and end_ts is not null order by start_ts desc limit 20) b) as typical`;
  if (!r?.start || !r.typical) return null;
  const end = new Date(r.start.getTime() + r.typical * 1000);
  return end.getTime() > Date.now() ? end : null;
}

/** What an unplanned stop of `hours` costs on this machine, from its own output rate over the last day (if it has one). */
async function lossOf(sql: Sql | Tx, machineId: number, hours: number): Promise<string> {
  const [r] = await sql<{ rate: number | null; unit: string | null }[]>`
    select avg(r.avg) filter (where r.avg > 0) as rate, max(t.unit) as unit from rollup_1h r join tags t on t.id = r.tag_id
    where t.machine_id = ${machineId} and t.name ~ '\\.Output$' and r.bucket > now() - interval '24 hours'`;
  if (!r?.rate) return `about ${hours} h of unplanned stop`;
  const lost = Math.round((r.rate * hours) / 1000) * 1000;
  return `about ${hours} h of unplanned stop, roughly ${lost.toLocaleString('en-IN')} ${(r.unit ?? '').replace(/\/h$/, '')} not made`;
}

/** Creates or updates the open recommendation of a watch from its latest analysis. */
export async function recommend(sql: Sql, w: Watch, r: PdmResult): Promise<number | null> {
  const [open] = await sql<{ id: number; status: string; created_at: Date }[]>`
    select id::int, status, created_at from maintenance_recs where model_id = ${w.id} and status in ('open', 'planned')`;
  const degrading = r.status === 'warn' || r.status === 'alarm' || (r.status === 'watch' && r.onset != null);
  if (!degrading) {
    // a part change seen in the data after the recommendation was made: close it by itself
    if (open && r.reset_at && r.reset_at * 1000 > open.created_at.getTime()) {
      await sql.begin(async (tx) => {
        await tx`update maintenance_recs set status = 'resolved', closed_at = now(), closed_by_name = 'historian',
          close_note = 'The signal stepped down (part changed) and is back to normal.', updated_at = now() where id = ${open.id}`;
        await audit(tx, { actor: { id: null, fullName: 'historian' }, action: 'maintenance.resolved', objectType: 'maintenance', objectId: open.id,
          reason: 'part change seen in the data' });
      });
    }
    return null;
  }
  const mode = modeOf(w.params);
  const [fm] = await sql<{ key: string; version: number; repair_hours: number }[]>`
    select key, version, repair_hours from current_failure_modes where key = ${mode} and active`;
  const f = fm ?? (await sql<{ key: string; version: number; repair_hours: number }[]>`select key, version, repair_hours from current_failure_modes where key = 'generic'`)[0]!;
  // the value the analysis uses (load-corrected when the watch has covariates: a heavier product needs more force)
  const ys = (r.series?.value ?? []).filter((x): x is number => x != null);
  const now = r.current ?? (ys.length ? ys[ys.length - 1]! : null);
  const base = r.baseline?.median ?? null;
  const thr = r.threshold ?? null;
  // rounded DOWN, like the 10 % gate of the analysis: it never says "10 %" while the estimate is still "too early"
  const raw = r.progress != null ? Math.floor(100 * r.progress + 1e-9)
    : now != null && base != null && thr != null && thr !== base ? Math.floor((100 * (now - base)) / (thr - base)) : null;
  const progress = raw != null && raw >= 0 ? raw : null;        // below normal: no "% of the way"
  const rul = remainingDays(r.rul_days, progress);
  // Early in the wear only the time at the current rate is known, and wear usually speeds up: on the validation runs
  // the real time left was 20-60 % of it for bearings and punches (about 100 % for a filter). So plan at 30 % of it,
  // medium priority (high if that is within 2 days) until a remaining-life estimate takes over.
  const early = rul == null && r.rate_days != null ? r.rate_days * 0.3 : null;
  const priority = early != null ? (early <= 2 ? 'high' : 'medium') : priorityOf(r.status, rul);
  let due = early != null ? new Date(Date.now() + early * 86400_000) : dueOf(rul);
  const stop = await nextPlannedStop(sql, w.machine_id);
  const atStop = stop && stop < due ? stop : null;
  if (atStop) due = atStop;
  const evidence = {
    signal: String(w.params.tag ?? ''), status: r.status, value: now, corrected: !!r.series_corrected, baseline: base, threshold: thr, progress_pct: progress,
    onset: r.onset ?? null, rul_days: rul, rul_range_days: r.rul_range_days ?? null, rate_days: rul == null ? r.rate_days ?? null : null, reset_at: r.reset_at ?? null, note: r.note ?? null,
    planned_stop: atStop, effect: await lossOf(sql, w.machine_id, f.repair_hours),
  };
  // the due DATE in plant time (a planned stop at 03:00 plant time is that day, not the UTC day before)
  const dueDay = new Intl.DateTimeFormat('en-CA', { timeZone: process.env.DISPLAY_TZ ?? 'Asia/Kolkata' }).format(due);
  if (open) {
    await sql`update maintenance_recs set priority = ${priority}, due_date = ${dueDay}, evidence = ${sql.json(evidence as never)},
      mode_key = ${f.key}, mode_version = ${f.version}, updated_at = now() where id = ${open.id}`;
    return open.id;
  }
  return sql.begin(async (tx) => {
    const [n] = await tx<{ id: number }[]>`insert into maintenance_recs (machine_id, model_id, mode_key, mode_version, priority, due_date, evidence)
      values (${w.machine_id}, ${w.id}, ${f.key}, ${f.version}, ${priority}, ${dueDay}, ${tx.json(evidence as never)})
      on conflict do nothing returning id::int`;
    if (n) await audit(tx, { actor: { id: null, fullName: 'historian' }, action: 'maintenance.recommend', objectType: 'maintenance', objectId: n.id,
      new: { mode: f.key, priority, due: dueDay, signal: evidence.signal, rul_days: rul } });
    return n?.id ?? null;
  });
}

/** A part change (seen in the data, or recorded by a person) supersedes the watch's open wear findings that started
 *  before it: they are closed, each with an audit line saying why. Returns how many were closed. */
export async function closeWearFindings(q: Sql | Tx, modelId: number, at: Date, reason: string, actor: { id: number | null; fullName: string } = { id: null, fullName: 'historian' }) {
  const closed = await q<{ id: number }[]>`update findings set closed_at = now() where model_id = ${modelId} and kind = 'pdm' and closed_at is null
    and start_ts < ${at} returning id::int`;
  for (const f of closed) await audit(q, { actor, action: 'finding.close', objectType: 'finding', objectId: f.id, reason });
  return closed.length;
}

/** The last part change for a watch (the wear trend starts again there). */
export async function lastPartChange(sql: Sql | Tx, modelId: number): Promise<number | null> {
  const [e] = await sql<{ at: Date }[]>`select at from maintenance_events where model_id = ${modelId} and kind = 'part_change' order by at desc limit 1`;
  return e ? e.at.getTime() / 1000 : null;
}

export function maintenanceRoutes(app: FastifyInstance, sql: Sql, master: Master, o: { identity?: Sql; links?: Links } = {}) {
  const actor = (u: { id: number; fullName: string }) => ({ id: u.id, fullName: u.fullName });
  // R10-6: a recommendation already planned in LEAD (a work order with source_ref 'historian:rec:<id>') shows that work
  // order and is not planned again here. No LEAD link (or the view is not there): null, the screen works as before.
  const leadOf = async (ids: number[]) => {
    const wos = await leadWorkOrders(o.links ?? {}, ids.map((id) => `historian:rec:${id}`));
    return new Map((wos ?? []).map((w) => [Number(w.source_ref.split(':')[2]), { number: w.number, status: w.status, targetDate: w.target_date, assignee: w.assigned_to_name }]));
  };

  app.get('/api/maintenance', { preHandler: requirePermission() }, async (req) => {
    const q = z.object({ state: z.enum(['open', 'all']).default('open'), machineId: z.coerce.number().int().optional() }).parse(req.query);
    const rows = await sql<Record<string, unknown>[]>`
      select r.id::int, r.machine_id::int as "machineId", r.model_id::int as "modelId", r.status, r.priority, r.due_date as "due", r.evidence,
        r.created_at as "createdAt", r.updated_at as "updatedAt", r.planned_for as "plannedFor", r.planned_by_name as "plannedBy", r.assignee,
        r.closed_at as "closedAt", r.closed_by_name as "closedBy", r.close_note as "closeNote", r.part_changed as "partChanged",
        f.key as "modeKey", f.name as mode, f.action, f.checks, f.effect, f.version as "modeVersion"
      from maintenance_recs r join failure_modes f on f.key = r.mode_key and f.version = r.mode_version
      where ${q.state === 'open' ? sql`r.status in ('open', 'planned')` : sql`true`} and ${q.machineId ? sql`r.machine_id = ${q.machineId}` : sql`true`}
      order by case r.priority when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 else 3 end, r.due_date, r.id`;
    const names = await machineNames(sql, master, [...new Set(rows.map((r) => r.machineId as number))]);
    const lead = await leadOf(rows.map((r) => r.id as number));
    return rows.map((r) => ({ ...r, machine: names.get(r.machineId as number) ?? null, lead: lead.get(r.id as number) ?? null }));
  });

  const step = async (req: import('fastify').FastifyRequest, from: string[], change: (tx: Tx, id: number) => Promise<unknown>, action: string, body: unknown) => {
    const id = parseId((req.params as { id: string }).id);
    if (!id) throw new Refusal('Unknown recommendation.');
    return sql.begin(async (tx) => {
      const [r] = await tx<{ status: string; machine_id: number; model_id: number }[]>`select status, machine_id::int, model_id::int from maintenance_recs where id = ${id} for update`;
      if (!r) throw new Refusal('Unknown recommendation.');
      if (!from.includes(r.status)) throw new Refusal(`This recommendation is ${r.status}.`);
      await change(tx, id);
      await audit(tx, { actor: actor(req.user!), action, objectType: 'maintenance', objectId: id, old: { status: r.status }, new: body });
      return { ok: true, machineId: r.machine_id, modelId: r.model_id };
    });
  };

  // People to pick for "who does it". Linked to the platform identity (IDENTITY_DATABASE_URL): active employees with any
  // Historian right. Not linked (or the link is off): the people this app already knows (everyone who has signed in
  // here). Admin / system accounts are never offered (they do not do maintenance work).
  app.get('/api/people', { preHandler: requirePermission('historian.maintenance.plan') }, async () =>
    (await identityPeople(o.identity)) ?? sql`select id::text, full_name as name from users where username <> 'demo-seed'
      and username !~* ${ADMIN_LOGIN} and full_name !~* ${ADMIN_NAME} order by full_name`);

  app.post<{ Params: { id: string } }>('/api/maintenance/:id/plan', { preHandler: requirePermission('historian.maintenance.plan') }, async (req, reply) => {
    const b = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), assignee: z.string().trim().min(2).max(80) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid', problems: ['Give a date and who will do it.'] });
    const recId = parseId(req.params.id);
    const wo = recId ? (await leadOf([recId])).get(recId) : undefined;
    if (wo) throw new Refusal(`Planned in LEAD already: work order ${wo.number}.`);
    return step(req, ['open', 'planned'], (tx, id) => tx`update maintenance_recs set status = 'planned', planned_for = ${b.data.date}, assignee = ${b.data.assignee},
      planned_by_name = ${req.user!.fullName}, updated_at = now() where id = ${id}`, 'maintenance.plan', b.data);
  });

  app.post<{ Params: { id: string } }>('/api/maintenance/:id/done', { preHandler: requirePermission('historian.maintenance.plan') }, async (req, reply) => {
    const b = z.object({ note: z.string().trim().min(3).max(500), partChanged: z.boolean().default(false), at: z.coerce.date().optional() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid', problems: ['Write what was done (3+ characters).'] });
    const at = b.data.at && b.data.at.getTime() <= Date.now() ? b.data.at : new Date();
    return step(req, ['open', 'planned'], async (tx, id) => {
      await tx`update maintenance_recs set status = 'done', closed_at = now(), closed_by_name = ${req.user!.fullName}, close_note = ${b.data.note},
        part_changed = ${b.data.partChanged}, updated_at = now() where id = ${id}`;
      if (b.data.partChanged) {
        const [e] = await tx<{ model_id: number }[]>`insert into maintenance_events (machine_id, model_id, at, kind, note, by_name)
          select machine_id, model_id, ${at}, 'part_change', ${b.data.note}, ${req.user!.fullName} from maintenance_recs where id = ${id} returning model_id::int`;
        if (e) await closeWearFindings(tx, e.model_id, at, `superseded: part changed (maintenance done: ${b.data.note})`, actor(req.user!));
      }
    }, 'maintenance.done', { ...b.data, at });
  });

  app.post<{ Params: { id: string } }>('/api/maintenance/:id/dismiss', { preHandler: requirePermission('historian.maintenance.plan') }, async (req, reply) => {
    const b = z.object({ reason: z.string().trim().min(3).max(500) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid', problems: ['Give a reason (3+ characters).'] });
    return step(req, ['open', 'planned'], (tx, id) => tx`update maintenance_recs set status = 'dismissed', closed_at = now(), closed_by_name = ${req.user!.fullName},
      close_note = ${b.data.reason}, updated_at = now() where id = ${id}`, 'maintenance.dismiss', b.data);
  });

  app.get('/api/failure-modes', { preHandler: requirePermission() }, async () =>
    sql`select key, version, name, action, checks, effect, repair_hours as "repairHours", active, created_at as "createdAt", created_by_name as "createdBy"
        from current_failure_modes order by name`);

  app.post('/api/failure-modes', { preHandler: requirePermission('historian.model.train') }, async (req, reply) => {
    const b = z.object({ key: z.string().regex(/^[a-z][a-z0-9_]{1,30}$/), name: z.string().trim().min(2).max(80), action: z.string().trim().min(5).max(500),
      checks: z.string().trim().max(500).default(''), effect: z.string().trim().max(500).default(''), repairHours: z.number().positive().max(720).default(4),
      active: z.boolean().default(true), reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid', problems: b.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    const d = b.data;
    return sql.begin(async (tx) => {
      const [old] = await tx<Record<string, unknown>[]>`select * from current_failure_modes where key = ${d.key}`;
      const [v] = await tx<{ version: number }[]>`insert into failure_modes (key, version, name, action, checks, effect, repair_hours, active, created_by_name)
        values (${d.key}, ${((old?.version as number) ?? 0) + 1}, ${d.name}, ${d.action}, ${d.checks}, ${d.effect}, ${d.repairHours}, ${d.active}, ${req.user!.fullName})
        returning version`;
      await audit(tx, { actor: actor(req.user!), action: 'failure_mode.change', objectType: 'failure_mode', objectId: d.key, old: old ?? undefined,
        new: { ...d, version: v!.version }, reason: d.reason });
      return { version: v!.version };
    });
  });
}
