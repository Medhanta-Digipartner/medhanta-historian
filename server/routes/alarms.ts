import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Sql } from '../db.js';
import { audit } from '../audit.js';
import { parseId, requirePermission } from '../auth.js';
import { Refusal, type Master } from '../master.js';
import { signedActions } from './auth.js';

// Alarms (excursions): opened and closed by the alarm job from signed limits. A person acknowledges with a comment;
// an ACTION-level alarm is acknowledged with an e-signature (it can lead to a deviation). Acks are insert-only.
// Alarms raised before signed limits were the rule (an older release alarmed on unsigned limit versions) are marked
// "unsignedLimit" on screen and in reports; they can still be acknowledged.

export function alarmRoutes(app: FastifyInstance, sql: Sql, _master: Master) {
  app.get('/api/alarms', { preHandler: requirePermission() }, async (req) => {
    const q = z.object({ state: z.enum(['open', 'unacked', 'all']).default('unacked'), machineId: z.coerce.number().int().optional(),
      limit: z.coerce.number().int().min(1).max(1000).default(300) }).parse(req.query);
    return sql`select a.id::int, a.tag_id as "tagId", t.name as tag, t.unit, t.machine_id::int as "machineId", a.level, a.direction,
        a.limit_value as "limit", a.limit_version as "limitVersion", a.start_ts as "start", a.end_ts as "end", a.worst,
        extract(epoch from coalesce(a.end_ts, now()) - a.start_ts)::int as "durationS",
        k.user_name as "ackBy", k.at as "ackAt", k.comment as "ackComment", k.signature_id::int as "ackSignatureId",
        (l.tag_id is not null and l.signature_id is null) as "unsignedLimit", bb.batch_no as "batchNo", bb.product as "batchProduct", ss.step as "batchStep"
      from alarms a join tags t on t.id = a.tag_id left join alarm_acks k on k.alarm_id = a.id
        left join tag_limits l on l.tag_id = a.tag_id and l.version = a.limit_version
        left join lateral (select b.id, b.batch_no, b.product from batches b where b.machine_id = t.machine_id and b.start_ts <= a.start_ts and (b.end_ts is null or b.end_ts > a.start_ts)
          order by (b.source = 'truebatch') desc, b.start_ts desc limit 1) bb on true
        left join lateral (select coalesce(nullif(s.step_name, ''), s.step) as step from batch_steps s where s.batch_id = bb.id and s.start_ts <= a.start_ts
          and (s.end_ts is null or s.end_ts > a.start_ts) order by s.start_ts desc limit 1) ss on true
      where ${q.state === 'open' ? sql`a.end_ts is null` : q.state === 'unacked' ? sql`(k.alarm_id is null or a.end_ts is null)` : sql`true`}
        and ${q.machineId ? sql`t.machine_id = ${q.machineId}` : sql`true`}
      order by a.start_ts desc limit ${q.limit}`;
  });

  app.post<{ Params: { id: string } }>('/api/alarms/:id/ack', { preHandler: requirePermission('historian.alarm.ack') }, async (req, reply) => {
    const id = parseId(req.params.id);
    const b = z.object({ comment: z.string().trim().min(3).max(500) }).safeParse(req.body);
    if (!id || !b.success) return reply.code(400).send({ error: 'invalid', problems: ['Write a comment (3+ characters).'] });
    return sql.begin(async (tx) => {
      const [a] = await tx<{ level: string }[]>`select level from alarms where id = ${id}`;
      if (!a) return reply.code(404).send({ error: 'not_found' });
      if (a.level === 'action') throw new Refusal('An action alarm is acknowledged with an e-signature.');
      const r = await tx`insert into alarm_acks (alarm_id, user_id, user_name, comment) values (${id}, ${req.user!.id}, ${req.user!.fullName}, ${b.data.comment})
        on conflict do nothing returning alarm_id`;
      if (!r.length) throw new Refusal('This alarm is already acknowledged.');
      await audit(tx, { actor: { id: req.user!.id, fullName: req.user!.fullName }, action: 'alarm.ack', objectType: 'alarm', objectId: id, new: { comment: b.data.comment } });
      return { ok: true };
    });
  });

  const ackBody = z.object({ alarmId: z.number().int().positive(), comment: z.string().trim().min(3).max(500) });
  signedActions.set('alarm.ack', {
    permission: 'historian.alarm.ack',
    meaning: 'Acknowledged action alarm',
    objectType: 'alarm',
    async prepare(q, payload) {
      const p = ackBody.parse(payload);
      const [a] = await q<{ tag: string; level: string; worst: number; limit_value: number; start_ts: Date; acked: boolean }[]>`
        select t.name as tag, a.level, a.worst, a.limit_value, a.start_ts, exists (select from alarm_acks k where k.alarm_id = a.id) as acked
        from alarms a join tags t on t.id = a.tag_id where a.id = ${p.alarmId}`;
      if (!a) throw new Refusal('Unknown alarm.');
      if (a.acked) throw new Refusal('This alarm is already acknowledged.');
      return { objectId: String(p.alarmId), content: { alarm: p.alarmId, tag: a.tag, worst: a.worst, limit: a.limit_value, start: a.start_ts, comment: p.comment },
        summary: `${a.tag}: ${a.level} alarm from ${a.start_ts.toISOString()}, worst ${a.worst} (limit ${a.limit_value})` };
    },
    async apply(tx, user, payload, signatureId) {
      const p = ackBody.parse(payload);
      await tx`insert into alarm_acks (alarm_id, user_id, user_name, comment, signature_id) values (${p.alarmId}, ${user.id}, ${user.fullName}, ${p.comment}, ${signatureId})`;
      return { ok: true };
    },
  });

  app.get('/api/findings', { preHandler: requirePermission() }, async (req) => {
    const q = z.object({ machineId: z.coerce.number().int().optional(), open: z.enum(['true', 'false']).default('true') }).parse(req.query);
    return sql`select f.id::int, f.machine_id::int as "machineId", f.kind, f.model_id::int as "modelId", f.start_ts as "start", f.last_ts as "last",
        f.severity, f.title, f.detail, f.target, f.closed_at as "closedAt", bb.batch_no as "batchNo", ss.step as "batchStep"
      from findings f left join lateral (select b.id, b.batch_no, b.product from batches b where b.machine_id = f.machine_id and b.start_ts <= f.start_ts and (b.end_ts is null or b.end_ts > f.start_ts)
          order by (b.source = 'truebatch') desc, b.start_ts desc limit 1) bb on true
        left join lateral (select coalesce(nullif(s.step_name, ''), s.step) as step from batch_steps s where s.batch_id = bb.id and s.start_ts <= f.start_ts
          and (s.end_ts is null or s.end_ts > f.start_ts) order by s.start_ts desc limit 1) ss on true
      where ${q.machineId ? sql`f.machine_id = ${q.machineId}` : sql`true`} and ${q.open === 'true' ? sql`f.closed_at is null` : sql`true`}
      order by f.last_ts desc limit 300`;
  });
  app.post<{ Params: { id: string } }>('/api/findings/:id/close', { preHandler: requirePermission('historian.alarm.ack') }, async (req, reply) => {
    const id = parseId(req.params.id);
    const b = z.object({ reason: z.string().trim().min(3).max(500) }).safeParse(req.body);
    if (!id || !b.success) return reply.code(400).send({ error: 'invalid', problems: ['Give a reason (3+ characters).'] });
    return sql.begin(async (tx) => {
      const r = await tx`update findings set closed_at = now() where id = ${id} and closed_at is null returning id`;
      if (!r.length) return reply.code(404).send({ error: 'not_found' });
      await audit(tx, { actor: { id: req.user!.id, fullName: req.user!.fullName }, action: 'finding.close', objectType: 'finding', objectId: id, reason: b.data.reason });
      return { ok: true };
    });
  });
}
