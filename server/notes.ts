import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Sql, Tx } from './db.js';
import { audit } from './audit.js';
import { parseId, requirePermission } from './auth.js';
import { Refusal, machineNames, type Master } from './master.js';
import { batchAt, type BatchAt } from './context.js';
import { shortName } from './mldata.js';
import { signedActions } from './routes/auth.js';

// C2 deviation notes (phase 3). Like TrueBatch's exceptions (Deviations D-65): the historian raises an EXCEPTION, a
// person decides. Nothing is filed on its own.
//   - an ACTION excursion (a signed action limit broken): one note per tag per batch (or per tag per plant day when no
//     batch was running on the machine); more excursions of the same tag in the same batch/day count into the open note
//   - an anomaly of an APPROVED (signed) anomaly model that started while a batch was running on the machine
// Each note keeps a trend snapshot (1-minute values around the event, the limits), so the investigator sees what the
// operator saw even after raw retention. A person with historian.alarm.ack either SENDS it to Deviations (then it shows
// in report.deviation_note_v1 with sent_at, the contract Deviations already reads from TrueBatch) or CLOSES it with a
// reason and an e-signature. The historian never writes to Deviations.

export const NOTE_LOOKBACK_DAYS = 7;
const HOUR = 3600_000;

export async function setPublicUrl(sql: Sql, url: string | undefined) {
  if (!url) return;
  const v = url.replace(/\/+$/, '');
  await sql`insert into app_settings (key, value) values ('public_url', ${v})
    on conflict (key) do update set value = excluded.value, updated_at = now() where app_settings.value <> excluded.value`;
}

const plantDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.DISPLAY_TZ ?? 'Asia/Kolkata' }).format(d);
const plantTime = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: process.env.DISPLAY_TZ ?? 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hour12: false }).format(d).replace(/\bSept\b/, 'Sep');
const fmt = (x: number | null | undefined) => (x == null ? '?' : Number(x.toPrecision(5)).toString());

interface Snap { from: number; to: number; tags: { id: number; name: string; unit: string; t: number[]; v: (number | null)[] }[];
  limits: { tagId: number; alertLo: number | null; alertHi: number | null; actionLo: number | null; actionHi: number | null }[]; marks: { start: number; end: number | null; label: string }[] }

/** The trend around an event, kept with the note: 1-minute means of the tags, one hour either side (max 8 h). */
export async function snapshot(q: Sql | Tx, tagIds: number[], start: Date, end: Date | null, label: string): Promise<Snap> {
  const from = new Date(start.getTime() - HOUR);
  const to = new Date(Math.min(Math.max((end ?? start).getTime(), start.getTime()) + HOUR, start.getTime() + 8 * HOUR, Date.now()));
  const meta = await q<{ id: number; name: string; unit: string }[]>`select id::int, name, unit from tags where id = any(${tagIds}) order by name`;
  const tags = [];
  for (const m of meta) {
    // 1-minute means straight from the raw values (the rollups may not have caught up with a fresh excursion yet)
    const rows = await q<{ t: number; v: number | null }[]>`select extract(epoch from date_trunc('minute', ts))::float8 as t,
        avg(value) filter (where quality = 0) as v from samples where tag_id = ${m.id} and ts >= ${from} and ts <= ${to} group by 1 order by 1`;
    tags.push({ ...m, t: rows.map((r) => r.t), v: rows.map((r) => (r.v == null ? null : Number(r.v.toPrecision(6)))) });
  }
  const limits = await q<Snap['limits']>`select tag_id::int as "tagId", alert_lo as "alertLo", alert_hi as "alertHi", action_lo as "actionLo", action_hi as "actionHi"
    from signed_limits where tag_id = any(${tagIds})`;
  return { from: from.getTime() / 1000, to: to.getTime() / 1000, tags, limits, marks: [{ start: start.getTime() / 1000, end: end ? end.getTime() / 1000 : null, label }] };
}

const batchText = (b: BatchAt | null) => (b ? `Batch ${b.batchNo}${b.product ? ` (${b.product})` : ''}${b.stepName || b.step ? `, step ${b.stepName || b.step}` : ''}` : 'No batch was running on this machine');

/** Makes and extends notes from new action excursions and in-batch anomalies. Returns notes made or extended. */
export async function runDeviationNotes(sql: Sql, master: Master, now = Date.now()): Promise<number> {
  const since = new Date(now - NOTE_LOOKBACK_DAYS * 86400_000);
  const alarms = await sql<{ id: number; tag_id: number; machine_id: number; name: string; unit: string; direction: string; limit_value: number; limit_version: number;
    start_ts: Date; end_ts: Date | null; worst: number }[]>`
    select a.id::int, a.tag_id, t.machine_id::int, t.name, t.unit, a.direction, a.limit_value, a.limit_version, a.start_ts, a.end_ts, a.worst
    from alarms a join tags t on t.id = a.tag_id
    join tag_limits l on l.tag_id = a.tag_id and l.version = a.limit_version and l.signature_id is not null
    where a.level = 'action' and a.start_ts > ${since} and t.machine_id is not null
      and not exists (select from deviation_note_alarms x where x.alarm_id = a.id)
    order by a.start_ts limit 200`;
  const anomalies = await sql<{ id: number; machine_id: number; start_ts: Date; last_ts: Date; title: string; detail: { top?: { tag: string }[] } }[]>`
    select f.id::int, f.machine_id::int, f.start_ts, f.last_ts, f.title, f.detail from findings f
    join models m on m.id = f.model_id and m.approved_signature_id is not null
    where f.kind = 'anomaly' and f.start_ts > ${since} and not exists (select from deviation_notes n where n.finding_id = f.id)
      and exists (select from batches b where b.machine_id = f.machine_id and b.start_ts <= f.start_ts and (b.end_ts is null or b.end_ts > f.start_ts))
    order by f.start_ts limit 100`;
  if (!alarms.length && !anomalies.length) return extendAnomalyNotes(sql);
  let codes = new Map<number, string>();
  try { codes = new Map([...(await machineNames(sql, master)).values()].map((m) => [m.id, m.code === '?' ? '' : m.code])); } catch { /* master data off: no code */ }
  let n = 0;
  for (const a of alarms) {
    const b = await batchAt(sql, a.machine_id, a.start_ts);
    const key = b ? `alarm:${a.tag_id}:batch:${b.batchId}` : `alarm:${a.tag_id}:day:${plantDay(a.start_ts)}`;
    const code = codes.get(a.machine_id) ?? '';
    const what = `${shortName(a.name)} ${a.direction === 'hi' ? 'above' : 'below'} its action limit ${fmt(a.limit_value)}${a.unit ? ` ${a.unit}` : ''} (worst ${fmt(a.worst)})`;
    await sql.begin(async (tx) => {
      const [open] = await tx<{ id: number; events: number; event_at: Date }[]>`select id::int, events, event_at from deviation_notes where group_key = ${key} and decision = 'open' for update`;
      if (open) {
        const events = open.events + 1;
        await tx`update deviation_notes set events = ${events}, last_at = greatest(last_at, ${a.end_ts ?? a.start_ts}),
          note = ${noteText(code, what, b, open.event_at, events, a.limit_version)} where id = ${open.id}`;
        await tx`insert into deviation_note_alarms (alarm_id, note_id) values (${a.id}, ${open.id})`;
        return;
      }
      const snap = await snapshot(tx, [a.tag_id], a.start_ts, a.end_ts, `action excursion ${shortName(a.name)}`);
      const title = `${code ? `${code} ` : ''}${what}`.slice(0, 200);
      const [r] = await tx<{ id: number }[]>`insert into deviation_notes (source, group_key, machine_id, equipment_code, tag_id, batch_id, batch_no, product, step,
          title, note, event_at, last_at, snapshot)
        values ('alarm', ${key}, ${a.machine_id}, ${code}, ${a.tag_id}, ${b?.batchId ?? null}, ${b?.batchNo ?? null}, ${b?.product ?? ''}, ${b ? b.stepName || b.step : null},
          ${title}, ${noteText(code, what, b, a.start_ts, 1, a.limit_version)}, ${a.start_ts}, ${a.end_ts ?? a.start_ts}, ${tx.json(snap as never)}) returning id::int`;
      await tx`insert into deviation_note_alarms (alarm_id, note_id) values (${a.id}, ${r!.id})`;
      await audit(tx, { actor: { id: null, fullName: 'historian' }, action: 'note.raise', objectType: 'deviation_note', objectId: r!.id,
        new: { source: 'alarm', alarmId: a.id, tag: a.name, batch: b?.batchNo ?? null } });
    });
    n++;
  }
  for (const f of anomalies) {
    const b = await batchAt(sql, f.machine_id, f.start_ts);
    if (!b) continue;                                     // anomalies outside a batch stay findings only
    const code = codes.get(f.machine_id) ?? '';
    const top = (f.detail?.top ?? []).map((x) => x.tag).slice(0, 3);
    const tagIds = top.length ? (await sql<{ id: number }[]>`select id::int from tags where machine_id = ${f.machine_id} and name = any(${top.map((t) => `${code}.${t}`)})`).map((r) => r.id) : [];
    await sql.begin(async (tx) => {
      const snap = await snapshot(tx, tagIds, f.start_ts, f.last_ts, 'unusual running');
      const title = `${code ? `${code} ` : ''}${f.title}`.slice(0, 200);
      const text = `${f.title} (approved anomaly model) on ${code || 'the machine'} from ${plantTime(f.start_ts)}. ${batchText(b)}. ` +
        `Tags that moved most: ${top.join(', ') || 'not known'}. The trend snapshot is kept with this note in the Historian.`;
      const [r] = await tx<{ id: number }[]>`insert into deviation_notes (source, group_key, machine_id, equipment_code, finding_id, batch_id, batch_no, product, step,
          title, note, event_at, last_at, snapshot)
        values ('anomaly', ${`finding:${f.id}`}, ${f.machine_id}, ${code}, ${f.id}, ${b.batchId}, ${b.batchNo}, ${b.product}, ${b.stepName || b.step},
          ${title}, ${text}, ${f.start_ts}, ${f.last_ts}, ${tx.json(snap as never)}) on conflict do nothing returning id::int`;
      if (r) await audit(tx, { actor: { id: null, fullName: 'historian' }, action: 'note.raise', objectType: 'deviation_note', objectId: r.id,
        new: { source: 'anomaly', findingId: f.id, batch: b.batchNo } });
    });
    n++;
  }
  return n + (await extendAnomalyNotes(sql));
}

/** An open anomaly note follows its finding while the finding grows. */
async function extendAnomalyNotes(sql: Sql) {
  const r = await sql`update deviation_notes n set last_at = f.last_ts from findings f
    where n.finding_id = f.id and n.decision = 'open' and f.last_ts > n.last_at returning n.id`;
  return r.length;
}

function noteText(code: string, what: string, b: BatchAt | null, first: Date, events: number, limitVersion: number) {
  return `${code ? `${code}: ` : ''}${what}, from ${plantTime(first)}${events > 1 ? ` (${events} excursions of this tag ${b ? 'in this batch' : 'that day'})` : ''}. ` +
    `${batchText(b)}. The limit is the signed action limit version ${limitVersion}. The trend snapshot is kept with this note in the Historian.`;
}

export function noteRoutes(app: FastifyInstance, sql: Sql, _master: Master) {
  app.get('/api/deviation-notes', { preHandler: requirePermission() }, async (req) => {
    const q = z.object({ decision: z.enum(['open', 'all']).default('open'), machineId: z.coerce.number().int().optional() }).parse(req.query);
    return sql`select id::int, source, machine_id::int as "machineId", equipment_code as "equipmentCode", batch_no as "batchNo", product, step, title, note,
        event_at as "eventAt", last_at as "lastAt", events, noted_at as "notedAt", decision, decided_at as "decidedAt", decided_by_name as "decidedBy", decision_reason as "reason"
      from deviation_notes where ${q.decision === 'open' ? sql`decision = 'open'` : sql`true`} and ${q.machineId ? sql`machine_id = ${q.machineId}` : sql`true`}
      order by event_at desc limit 300`;
  });

  app.get<{ Params: { id: string } }>('/api/deviation-notes/:id', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    const [n] = id ? await sql`select id::int, source, machine_id::int as "machineId", equipment_code as "equipmentCode", batch_no as "batchNo", product, step, title, note,
        event_at as "eventAt", last_at as "lastAt", events, noted_at as "notedAt", decision, decided_at as "decidedAt", decided_by_name as "decidedBy", decision_reason as "reason",
        snapshot, (select value from app_settings where key = 'public_url') as "publicUrl"
      from deviation_notes where id = ${id}` : [];
    if (!n) return reply.code(404).send({ error: 'not_found' });
    return n;
  });

  // Send to Deviations: the note shows in report.deviation_note_v1 with sent_at; Deviations files it once.
  app.post<{ Params: { id: string } }>('/api/deviation-notes/:id/send', { preHandler: requirePermission('historian.alarm.ack') }, async (req, reply) => {
    const id = parseId(req.params.id);
    if (!id) return reply.code(400).send({ error: 'invalid' });
    return sql.begin(async (tx) => {
      const [r] = await tx`update deviation_notes set decision = 'sent', decided_at = now(), decided_by_name = ${req.user!.fullName}
        where id = ${id} and decision = 'open' returning id`;
      if (!r) throw new Refusal('This note is already decided.');
      await audit(tx, { actor: { id: req.user!.id, fullName: req.user!.fullName }, action: 'note.send', objectType: 'deviation_note', objectId: id,
        new: { decision: 'sent' }, reason: 'sent to Deviations' });
      return { ok: true };
    });
  });

  const closeBody = z.object({ noteId: z.number().int().positive() });
  signedActions.set('note.close', {
    permission: 'historian.alarm.ack',
    meaning: 'Closed deviation note (no deviation needed)',
    objectType: 'deviation_note',
    async prepare(q, payload) {
      const p = closeBody.parse(payload);
      const [n] = await q<{ title: string; decision: string; batch_no: string | null; event_at: Date }[]>`select title, decision, batch_no, event_at from deviation_notes where id = ${p.noteId}`;
      if (!n) throw new Refusal('Unknown note.');
      if (n.decision !== 'open') throw new Refusal('This note is already decided.');
      return { objectId: String(p.noteId), content: { note: p.noteId, title: n.title, batch: n.batch_no, at: n.event_at }, summary: `Close without a deviation: ${n.title}` };
    },
    async apply(tx, user, payload, signatureId) {
      const p = closeBody.parse(payload);
      const [sig] = await tx<{ reason: string }[]>`select reason from signatures where id = ${signatureId}`;
      await tx`update deviation_notes set decision = 'closed', decided_at = now(), decided_by_name = ${user.fullName}, decision_reason = ${sig!.reason},
        signature_id = ${signatureId} where id = ${p.noteId} and decision = 'open'`;
      return { ok: true };
    },
  });
}
