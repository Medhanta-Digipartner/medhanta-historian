import { createHash } from 'node:crypto';
import type { Sql, Tx } from './db.js';
import { ConnectionOff, machineNames, type Master } from './master.js';

export interface AuditEvent {
  actor?: { id: number | null; fullName: string } | null;
  action: string;
  objectType: string;
  objectId?: string | number | null;
  old?: unknown;
  new?: unknown;
  reason?: string | null;
}

/** Called inside the same transaction as the change it records (insert-only table). */
export async function audit(tx: Tx | Sql, e: AuditEvent): Promise<void> {
  await tx`
    insert into audit_log (actor_id, actor_name, action, object_type, object_id, old_value, new_value, reason)
    values (${e.actor?.id ?? null}, ${e.actor?.fullName ?? null}, ${e.action}, ${e.objectType},
            ${e.objectId == null ? null : String(e.objectId)},
            ${e.old === undefined ? null : tx.json(e.old as never)}, ${e.new === undefined ? null : tx.json(e.new as never)},
            ${e.reason ?? null})`;
}

/** Stable hash of signed content: keys sorted, so the same content always hashes the same. */
export function contentHash(content: unknown): string {
  const norm = (v: unknown): unknown => Array.isArray(v) ? v.map(norm)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])]))
    : v;
  return createHash('sha256').update(JSON.stringify(norm(content))).digest('hex');
}

// ---------------------------------------------------------------------------------------------- names for display
// The audit rows keep ids (insert-only, never changed); the screen shows names: a machine by its master-data code and
// name, a person by name, a tag/connection/collector by name, a model/recommendation/finding/alarm in words. Read live
// at display time, old rows too. When the object is gone (or master data is off), the row's own code/name is used, else
// nothing is given and the screen shows the id.
export interface AuditRef { objectType: string; objectId: string | null; old?: unknown; new?: unknown }
export interface AuditNames { objects: Map<string, string>; values: Map<string, string> }
const MACHINE_KEYS = ['machineId', 'machine_id'];
const COLLECTOR_KEYS = ['collectorId', 'collector_id'];
const KIND_WORDS: Record<string, string> = { mspc: 'Anomaly detection', pdm: 'Wear watch', golden: 'Golden batch', importance: 'Tags that matter' };

export async function auditNames(q: Sql, master: Master, rows: AuditRef[]): Promise<AuditNames> {
  const objects = new Map<string, string>();
  const values = new Map<string, string>();
  const ids = (type: string) => [...new Set(rows.filter((r) => r.objectType === type && r.objectId != null && /^\d{1,15}$/.test(r.objectId))
    .map((r) => Number(r.objectId)))];
  const fields = (r: AuditRef) => [r.old, r.new].filter((v): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v));
  const valueIds = (keys: string[]) => [...new Set(rows.flatMap((r) => fields(r).flatMap((o) => keys.map((k) => o[k]))).filter((v): v is number => Number.isInteger(v)))];

  const [users, tags, conns, collectors, models, recs, finds, alarms, modes] = await Promise.all([
    q<{ id: number; name: string }[]>`select id::int, full_name as name from users where id = any(${ids('user')})`,
    q<{ id: number; name: string }[]>`select id::int, name from tags where id = any(${ids('tag')})`,
    q<{ id: number; name: string }[]>`select id::int, name from connections where id = any(${ids('connection')})`,
    q<{ id: number; name: string }[]>`select id::int, name from collectors where id = any(${[...new Set([...ids('collector'), ...valueIds(COLLECTOR_KEYS)])]})`,
    q<{ id: number; kind: string; version: number; machine_id: number }[]>`select id::int, kind, version, machine_id::int from models where id = any(${ids('model')})`,
    q<{ id: number; mode: string; machine_id: number }[]>`select r.id::int, coalesce(f.name, r.mode_key) as mode, r.machine_id::int from maintenance_recs r
      left join failure_modes f on f.key = r.mode_key and f.version = r.mode_version where r.id = any(${ids('maintenance')})`,
    q<{ id: number; title: string; machine_id: number }[]>`select id::int, title, machine_id::int from findings where id = any(${ids('finding')})`,
    q<{ id: number; tag: string; level: string; direction: string }[]>`select a.id::int, t.name as tag, a.level, a.direction from alarms a
      join tags t on t.id = a.tag_id where a.id = any(${ids('alarm')})`,
    q<{ key: string; name: string }[]>`select key, name from current_failure_modes
      where key = any(${[...new Set(rows.filter((r) => r.objectType === 'failure_mode' && r.objectId).map((r) => r.objectId!))]})`,
  ]);

  // Machines: every machine the rows name (directly, or through a model, recommendation or finding), in one master read.
  const machineIds = [...new Set([...ids('machine'), ...valueIds(MACHINE_KEYS), ...models.map((m) => m.machine_id), ...recs.map((m) => m.machine_id),
    ...finds.map((m) => m.machine_id)])];
  const machines = new Map<number, { code: string; name: string }>();
  if (machineIds.length) {
    try {
      for (const [id, m] of await machineNames(q, master, machineIds)) if (m.code !== '?') machines.set(id, { code: m.code, name: m.name });
    } catch (e) {
      if (!(e instanceof ConnectionOff)) throw e;
    }
  }
  // A machine row that is gone from master data (or master data is off) keeps the code and name it was added with.
  for (const r of rows) {
    const n = r.new as { code?: unknown; name?: unknown } | null | undefined;
    if (r.objectType === 'machine' && r.objectId && n && typeof n.code === 'string' && !machines.has(Number(r.objectId)))
      machines.set(Number(r.objectId), { code: n.code, name: typeof n.name === 'string' ? n.name : '' });
  }
  const machineWords = (id: number) => { const m = machines.get(id); return m ? `${m.code}${m.name ? ` ${m.name}` : ''}` : null; };
  const code = (id: number) => machines.get(id)?.code;

  for (const id of ids('machine')) { const w = machineWords(id); if (w) objects.set(`machine:${id}`, w); }
  for (const id of valueIds(MACHINE_KEYS)) { const w = machineWords(id); if (w) for (const k of MACHINE_KEYS) values.set(`${k}:${id}`, w); }
  for (const c of collectors) for (const k of COLLECTOR_KEYS) values.set(`${k}:${c.id}`, c.name);
  for (const u of users) objects.set(`user:${u.id}`, u.name);
  for (const t of tags) objects.set(`tag:${t.id}`, t.name);
  for (const c of conns) objects.set(`connection:${c.id}`, c.name);
  for (const c of collectors) objects.set(`collector:${c.id}`, c.name);
  const on = (id: number) => (code(id) ? `, ${code(id)}` : '');
  for (const m of models) objects.set(`model:${m.id}`, `${KIND_WORDS[m.kind] ?? m.kind} v${m.version}${on(m.machine_id)}`);
  for (const r of recs) objects.set(`maintenance:${r.id}`, `${r.mode}${on(r.machine_id)}`);
  for (const f of finds) objects.set(`finding:${f.id}`, `${f.title}${on(f.machine_id)}`);
  for (const a of alarms) objects.set(`alarm:${a.id}`, `${a.tag} ${a.level} ${a.direction === 'hi' ? 'high' : 'low'}`);
  for (const m of modes) objects.set(`failure_mode:${m.key}`, m.name);
  return { objects, values };
}

/** The value names one row needs, as { "machineId:3": "TP-01 Tablet press" }. */
export function valueNames(names: AuditNames, r: AuditRef): Record<string, string> {
  const out: Record<string, string> = {};
  for (const o of [r.old, r.new]) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      const w = names.values.get(`${k}:${String(v)}`);
      if (w) out[`${k}:${String(v)}`] = w;
    }
  }
  return out;
}
