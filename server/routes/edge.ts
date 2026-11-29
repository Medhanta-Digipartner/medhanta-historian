import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Sql } from '../db.js';
import { seedUntil } from '../demo.js';

// The collector API. A collector connects OUT to the app (firewall friendly), pulls its config, pushes values and
// status. It authenticates with its own key (shown once when the collector is registered; only a hash is stored).
// The collector never receives anything it could write to a machine: config is connection + tag lists only.

export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');
export const newCollectorKey = () => randomBytes(24).toString('base64url');

const MAX_SAMPLES = 20000;
const sampleRow = z.tuple([z.number().int().positive(), z.number().int(), z.number().nullable(), z.string().max(500).nullable(),
  z.union([z.literal(0), z.literal(1), z.literal(2)]), z.number().int().min(0).max(4294967295).nullable()]);

export async function collectorOf(sql: Sql, req: FastifyRequest): Promise<{ id: number; name: string } | null> {
  const m = /^Bearer ([A-Za-z0-9._-]{2,40}):([A-Za-z0-9_-]{20,100})$/.exec(req.headers.authorization ?? '');
  if (!m) return null;
  const [c] = await sql<{ id: number; name: string }[]>`
    select id::int, name from collectors where name = ${m[1]!} and key_hash = ${hashKey(m[2]!)} and active`;
  return c ?? null;
}

export async function edgeConfig(sql: Sql, collectorId: number) {
  const conns = await sql<{ id: number; name: string; kind: string; endpoint: string; settings: unknown; version: number }[]>`
    select id::int, name, kind, endpoint, settings, version from connections where collector_id = ${collectorId} and active order by id`;
  const tags = await sql<{ id: number; connection_id: number; source_ref: string; scan_ms: number; deadband: number; deadband_pct: boolean; data_type: string }[]>`
    select t.id, t.connection_id::int, t.source_ref, t.scan_ms, t.deadband, t.deadband_pct, t.data_type
    from tags t join connections c on c.id = t.connection_id
    where c.collector_id = ${collectorId} and c.active and t.active and t.kind = 'source' order by t.id`;
  const body = conns.map((c) => ({ ...c, tags: tags.filter((t) => t.connection_id === c.id).map(({ connection_id: _c, ...t }) => t) }));
  const version = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16);
  return { version, connections: body };
}

/** Inserts samples (idempotent: a replayed buffer adds nothing twice) and marks their hours for the rollup job. */
export async function ingest(sql: Sql, collectorId: number | null, rows: z.infer<typeof sampleRow>[]) {
  if (!rows.length) return { accepted: 0 };
  const cols = { tag: [] as number[], ts: [] as string[], v: [] as (number | null)[], txt: [] as (string | null)[], q: [] as number[], st: [] as (number | null)[] };
  for (const r of rows) {
    cols.tag.push(r[0]); cols.ts.push(new Date(r[1]).toISOString()); cols.v.push(r[2] != null && Number.isFinite(r[2]) ? r[2] : null);
    cols.txt.push(r[3]); cols.q.push(r[4]); cols.st.push(r[5]);
  }
  // Make sure the day partitions exist (a buffer replay can carry values from days ago).
  const days = [...new Set(cols.ts.map((t) => t.slice(0, 10)))].sort();
  await sql`select ensure_partitions_range(${days[0]!}::date, ${days[days.length - 1]!}::date)`;
  const owned = collectorId == null ? sql`true`
    : sql`t.connection_id in (select id from connections where collector_id = ${collectorId})`;
  const res = await sql`
    with u as (
      select * from unnest(${cols.tag}::int[], ${cols.ts}::timestamptz[], ${cols.v}::float8[], ${cols.txt}::text[], ${cols.q}::int2[], ${cols.st}::int8[])
        as u(tag_id, ts, value, text_value, quality, status)
    ), ins as (
      insert into samples (tag_id, ts, value, text_value, quality, status)
      select u.tag_id, u.ts, u.value, u.text_value, u.quality, u.status from u join tags t on t.id = u.tag_id
      where t.active and ${owned}
      on conflict (tag_id, ts) do nothing
      returning tag_id, ts
    ), dirty as (
      insert into rollup_dirty (tag_id, hour) select distinct tag_id, date_trunc('hour', ts) from ins
      on conflict do nothing
    )
    select count(*)::int as n from ins`;
  return { accepted: (res[0] as { n: number }).n };
}

export function edgeRoutes(app: FastifyInstance, sql: Sql) {
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/edge/')) return;
    const c = await collectorOf(sql, req);
    if (!c) return reply.code(401).send({ error: 'unknown collector or key' });
    (req as FastifyRequest & { collector?: { id: number; name: string } }).collector = c;
  });
  const cid = (req: FastifyRequest) => (req as FastifyRequest & { collector: { id: number } }).collector.id;

  app.get('/edge/v1/config', async (req) => ({ ...(await edgeConfig(sql, cid(req))), seedUntil: await seedUntil(sql, cid(req)) }));

  app.post('/edge/v1/samples', { bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    const b = z.object({ samples: z.array(sampleRow).max(MAX_SAMPLES) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid samples' });
    return ingest(sql, cid(req), b.data.samples);
  });

  app.post('/edge/v1/status', async (req, reply) => {
    const b = z.object({
      version: z.string().max(40), bufferRows: z.number().int().min(0), bufferOldest: z.number().int().nullable(),
      connections: z.array(z.object({ id: z.number().int(), state: z.enum(['connected', 'connecting', 'error']), since: z.number().int(),
        lastError: z.string().max(500).nullable(), lastValueAt: z.number().int().nullable(), detail: z.record(z.unknown()).default({}) })).max(500),
    }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid status' });
    const id = cid(req);
    const d = b.data;
    await sql`insert into collector_status (collector_id, seen_at, version, buffer_rows, buffer_oldest)
      values (${id}, now(), ${d.version}, ${d.bufferRows}, ${d.bufferOldest ? new Date(d.bufferOldest) : null})
      on conflict (collector_id) do update set seen_at = now(), version = excluded.version, buffer_rows = excluded.buffer_rows,
        buffer_oldest = excluded.buffer_oldest`;
    for (const c of d.connections) {
      await sql`insert into connection_status (connection_id, state, since, last_error, last_value_at, detail)
        select ${c.id}, ${c.state}, ${new Date(c.since)}, ${c.lastError}, ${c.lastValueAt ? new Date(c.lastValueAt) : null}, ${sql.json(c.detail as never)}
        where exists (select from connections where id = ${c.id} and collector_id = ${id})
        on conflict (connection_id) do update set state = excluded.state, since = excluded.since, last_error = excluded.last_error,
          last_value_at = excluded.last_value_at, detail = excluded.detail`;
    }
    return { ok: true };
  });

  app.get('/edge/v1/jobs', async (req) => {
    return sql`select b.id::int, b.connection_id::int as "connectionId" from browse_jobs b join connections c on c.id = b.connection_id
               where c.collector_id = ${cid(req)} and b.done_at is null and b.requested_at > now() - interval '10 minutes' order by b.id`;
  });

  app.post<{ Params: { id: string } }>('/edge/v1/jobs/:id', { bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    const b = z.object({ error: z.string().max(500).nullable().default(null), items: z.array(z.object({
      ref: z.string().max(300), name: z.string().max(200), path: z.string().max(500).default(''), unit: z.string().max(40).default(''),
      dataType: z.enum(['number', 'bool', 'text']).default('number'), description: z.string().max(300).default(''),
      sample: z.union([z.number(), z.string(), z.boolean(), z.null()]).optional(),
    })).max(20000).default([]) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid result' });
    const r = await sql`update browse_jobs set done_at = now(), error = ${b.data.error}, result = ${sql.json(b.data.items as never)}
      where id = ${Number(req.params.id)} and done_at is null
        and connection_id in (select id from connections where collector_id = ${cid(req)}) returning id`;
    return { ok: r.length === 1 };
  });
}
