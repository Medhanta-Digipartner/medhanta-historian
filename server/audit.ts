import { createHash } from 'node:crypto';
import type { Sql, Tx } from './db.js';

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
