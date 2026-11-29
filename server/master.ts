import type { Sql, Tx } from './db.js';

// Machines are Medhanta master data (report.equipment_v1), read live with this product's own login over a second
// pool; no local copy (D-02). `machines` here is only the id map (local id <-> master item id).

export interface Equipment { itemId: string; code: string; name: string; type: string | null; version: number; active: boolean }

export interface Master {
  /** Equipment items, inactive included; only the given ids when passed. Throws ConnectionOff on a cut link. */
  equipment(ids?: string[]): Promise<Equipment[]>;
}

export const CONNECTION_OFF = 'Connection to master data is off. Ask your administrator.';
export class ConnectionOff extends Error {
  statusCode = 503;
  constructor(message = CONNECTION_OFF) { super(message); }
}
export class Refusal extends Error {
  statusCode = 400;
  constructor(message: string) { super(message); }
}
export const MASTER_TIMEOUTS = { statementTimeoutMs: 5000, connectTimeoutS: 5 };

export const isCut = (e: unknown) => {
  const code = (e as { code?: string }).code ?? '';
  return ['42501', '28000', '57P01', '57014', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'CONNECT_TIMEOUT',
    'CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED'].includes(code) || code.startsWith('08');
};

export function sqlMaster(md: Sql, schema = 'report'): Master {
  return {
    equipment: async (ids) => {
      try {
        const rows = await md.unsafe<{ id: string; code: string; name: string; type: string | null; version: number; active: boolean }[]>(
          `select id::text, code, name, type, version, active from ${schema}.equipment_v1 ${ids ? 'where id = any($1::uuid[])' : ''} order by code`,
          ids ? [ids] : []);
        return rows.map((r) => ({ itemId: r.id, code: r.code, name: r.name, type: r.type ?? null, version: Number(r.version), active: r.active }));
      } catch (e) {
        if (isCut(e)) throw new ConnectionOff();
        throw e;
      }
    },
  };
}

/** PL-08 write-time check: the machine must exist in master data and be active, else the write is refused. */
export async function requireActiveMachine(q: Sql | Tx, master: Master, machineId: number | null | undefined) {
  if (machineId == null) return;
  const [row] = await q<{ item_id: string }[]>`select item_id::text from machines where id = ${machineId}`;
  if (!row) throw new Refusal('Unknown machine.');
  const [m] = await master.equipment([row.item_id]);
  if (!m) throw new Refusal('This machine is not in master data.');
  if (!m.active) throw new Refusal(`Machine ${m.code} is not active in master data.`);
}

/** Live names for local machine ids (PL-08 for displays). */
export async function machineNames(q: Sql | Tx, master: Master, ids?: number[]) {
  const maps = ids
    ? await q<{ id: number; item_id: string }[]>`select id::int, item_id::text from machines where id = any(${ids})`
    : await q<{ id: number; item_id: string }[]>`select id::int, item_id::text from machines`;
  const items = maps.length ? await master.equipment(maps.map((m) => m.item_id)) : [];
  const byItem = new Map(items.map((i) => [i.itemId, i]));
  return new Map(maps.map((m) => {
    const i = byItem.get(m.item_id);
    return [m.id, { id: m.id, itemId: m.item_id, code: i?.code ?? '?', name: i?.name ?? '(not in master data)', type: i?.type ?? null, active: i?.active ?? false }];
  }));
}
