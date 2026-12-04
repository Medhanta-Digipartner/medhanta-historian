import type { Sql, Tx } from './db.js';

// Machines are Medhanta master data (report.equipment_v1), read live with this product's own login over a second
// pool; no local copy (D-02). `machines` here is only the id map (local id <-> master item id).

export interface Equipment { itemId: string; code: string; name: string; type: string | null; version: number; active: boolean }

export interface Master {
  /** Equipment items, inactive included; only the given ids when passed. Throws ConnectionOff on a cut link. */
  equipment(ids?: string[]): Promise<Equipment[]>;
  /** Product names by product code (master data report.product_v1), display only: null when not readable. */
  products?(codes: string[]): Promise<Map<string, string> | null>;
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
    products: async (codes) => {
      if (!codes.length) return new Map();
      try {
        const rows = await md.unsafe<{ code: string; name: string }[]>(`select code, name from ${schema}.product_v1 where code = any($1::text[])`, [codes]);
        return new Map(rows.map((r) => [r.code, r.name]));
      } catch {
        return null;             // not granted to this product (yet), or master data is off: names are display only
      }
    },
  };
}

/**
 * The machine's product code -> master-data product code, when they differ (HISTORIAN_PRODUCT_CODES="PARA500=FG-PCM500,...").
 * Demo: the simulated press of older demo installations sends PARA500 (= FG-PCM500, paracetamol 500 mg) and MET850
 * (metformin 850 mg: no such product in the demo master data, so it is shown as "no master product"). New demo
 * installations send the master codes themselves (see edgeKey in demo.ts).
 */
export const productAliases = (env = process.env.HISTORIAN_PRODUCT_CODES ?? (process.env.HISTORIAN_DEMO === '1' ? 'PARA500=FG-PCM500' : '')) =>
  new Map(env.split(',').map((x) => x.split('=').map((y) => y.trim())).filter((x): x is [string, string] => x.length === 2 && !!x[0] && !!x[1]));

/** Writes the product-code map into app_settings ('product_codes'), so the published views give the master code (R10-5). */
export async function setProductCodes(sql: Sql | Tx, map = productAliases()) {
  const v = [...map].map(([a, b]) => `${a}=${b}`).join(',');
  await sql`insert into app_settings (key, value) values ('product_codes', ${v})
    on conflict (key) do update set value = excluded.value, updated_at = now() where app_settings.value <> excluded.value`;
}

/**
 * Product names for the product codes a machine sends (display only; the code is kept when no name is found).
 * A code that master data was read for but does not know maps to null ("no master product"); when master data could
 * not be read at all the map is empty (no claim either way).
 */
export async function productNames(master: Master, codes: string[]): Promise<Map<string, string | null>> {
  const alias = productAliases();
  const want = [...new Set(codes.filter(Boolean))];
  if (!want.length || !master.products) return new Map();
  const names = await master.products([...new Set(want.map((c) => alias.get(c) ?? c))]);
  if (!names) return new Map();
  return new Map(want.map((c) => [c, names.get(alias.get(c) ?? c) ?? null]));
}

/** A product code in words for headings: "name (code)", "code (no master product)", or the code alone. */
export function productLabel(names: Map<string, string | null>, code: string) {
  const n = names.get(code);
  return n ? `${n} (${code})` : n === null ? `${code} (no master product)` : code;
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
