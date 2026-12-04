import type { Sql, Tx } from './db.js';
import { runAlarms } from './jobs.js';
import { audit, contentHash } from './audit.js';
import type { Master } from './master.js';
import type { MlClient } from './ml.js';
import { hashKey } from './routes/edge.js';
import { parseRegisterMap } from '../shared/registers.js';
import { DETREND_DAYS_FOR, productGroups, storeModel } from './routes/ml.js';
import { machineData, machineEvents, shortName } from './mldata.js';
import { AHU_REGISTER_MAP } from '../shared/ahu-map.js';
import type { Links } from './links.js';
import { DEMO_LAB, demoLabResults } from './demolab.js';

// The bundled collector ("plant-edge" service) and, on the DEMO installation only (HISTORIAN_DEMO=1, like TrueBatch's
// TRUEBATCH_DEMO), the simulated plant set up the way an engineer would: three machines from master data, their
// connections, a browse of each, tags imported from it, roles, calculated tags, limits, and once the simulated
// history is in, ML models (left unapproved: QA approves them on screen). Every change is audited as "demo seed".
// Alarms use only signed limits, so the demo limits are signed by a DEMO-ONLY "demo seed" person (a users row that
// cannot sign in: no core employee has its id), with the reason saying so. Never for a plant.

export const EDGE_COLLECTOR = 'plant-edge';
const SEED = { id: null, fullName: 'demo seed (DEMO-ONLY simulated plant)' };
const REASON = 'demo seed: simulated plant for the demo installation (not plant data)';
/** Fixed id of the DEMO-ONLY signer (not a core employee id: core ids are random v4 UUIDs). */
export const DEMO_SIGNER = { employeeId: '00000000-0000-4000-8000-00000000de00', username: 'demo-seed', fullName: 'demo seed (DEMO-ONLY simulated plant)' };

/** The DEMO-ONLY signer of the seeded limits (made once). */
export async function demoSigner(tx: Sql | Tx): Promise<number> {
  const [u] = await tx<{ id: number }[]>`insert into users (employee_id, username, full_name)
    values (${DEMO_SIGNER.employeeId}, ${DEMO_SIGNER.username}, ${DEMO_SIGNER.fullName})
    on conflict (employee_id) do update set full_name = excluded.full_name returning id::int`;
  return u!.id;
}

/** Seeds one limit set, signed by the DEMO-ONLY signer (signature row + audit), so alarms use it from day one. */
export async function seedSignedLimits(tx: Sql | Tx, tagId: number, tagName: string,
  l: { alertLo: number | null; alertHi: number | null; actionLo: number | null; actionHi: number | null; delayS: number }) {
  const [have] = await tx`select 1 from tag_limits where tag_id = ${tagId} limit 1`;
  if (have) return false;
  const signer = await demoSigner(tx);
  const content = { tag: tagName, tagId, ...l };
  const reason = `${REASON}; signed by the demo seed (DEMO-ONLY)`;
  const [sig] = await tx<{ id: number }[]>`insert into signatures (user_id, signer_name, meaning, object_type, object_id, reason, content_hash)
    values (${signer}, ${DEMO_SIGNER.fullName}, 'Approved tag limits', 'tag', ${String(tagId)}, ${reason}, ${contentHash(content)}) returning id::int`;
  await tx`insert into tag_limits (tag_id, version, alert_lo, alert_hi, action_lo, action_hi, delay_s, signature_id)
    values (${tagId}, 1, ${l.alertLo}, ${l.alertHi}, ${l.actionLo}, ${l.actionHi}, ${l.delayS}, ${sig!.id})`;
  await audit(tx, { actor: { id: signer, fullName: DEMO_SIGNER.fullName }, action: 'limits.seed', objectType: 'tag', objectId: tagId,
    new: { ...l, signed: true, signatureId: sig!.id }, reason });
  return true;
}

/**
 * The bundled collector's key, without any secret in the installation config: the app makes a random key once and
 * writes it (with the demo flag) into a volume shared ONLY with the edge container (EDGE_SHARE, read-only there), so the
 * edge never needs the app's settings file with its database password. HISTORIAN_EDGE_KEY, if set, is used instead.
 */
export async function edgeKey(sql?: Sql): Promise<string | undefined> {
  if (process.env.HISTORIAN_EDGE_KEY) return process.env.HISTORIAN_EDGE_KEY;
  const dir = process.env.EDGE_SHARE;
  if (!dir) return undefined;
  const { existsSync, readFileSync, writeFileSync, renameSync } = await import('node:fs');
  const { randomBytes } = await import('node:crypto');
  const file = `${dir}/edge.json`;
  let key: string | undefined;
  try { key = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { key?: string }).key : undefined; } catch { key = undefined; }
  key ??= randomBytes(24).toString('base64url');
  const demo = process.env.HISTORIAN_DEMO === '1';
  const products = demo && sql ? await demoSimProducts(sql) : undefined;
  writeFileSync(`${file}.tmp`, JSON.stringify({ key, name: EDGE_COLLECTOR, demo, ...(products ? { products } : {}) }), { mode: 0o644 });
  renameSync(`${file}.tmp`, file);
  return key;
}

/** The demo master-data products the simulated press makes on a NEW demo installation (paracetamol 500 mg, metformin 500 mg). */
export const DEMO_PRODUCTS = ['FG-PCM500', 'FG-MET500'];
/** Machine codes of the simulated press on demo installations made before this (kept there, so the history, golden
 * batches and per-product models stay one series). */
export const LEGACY_DEMO_PRODUCTS = ['PARA500', 'MET850'];
/** Which product codes the demo's simulated press sends: the old codes where batches with them exist, else master codes. */
export async function demoSimProducts(sql: Sql | Tx): Promise<string[]> {
  const [r] = await sql<{ legacy: boolean }[]>`select exists (select from batches where product = any(${LEGACY_DEMO_PRODUCTS})) as legacy`;
  return r?.legacy ? LEGACY_DEMO_PRODUCTS : DEMO_PRODUCTS;
}

/** The bundled collector's key (see edgeKey); only its hash is stored. */
export async function ensureEdgeCollector(sql: Sql, key: string | undefined) {
  if (!key || key.length < 20) return null;
  const h = hashKey(key);
  const [c] = await sql<{ id: number; key_hash: string }[]>`select id::int, key_hash from collectors where name = ${EDGE_COLLECTOR}`;
  if (c && c.key_hash === h) return c.id;
  return sql.begin(async (tx) => {
    if (c) {
      await tx`update collectors set key_hash = ${h} where id = ${c.id}`;
      await audit(tx, { actor: { id: null, fullName: 'installation' }, action: 'collector.key', objectType: 'collector', objectId: c.id, reason: 'key from the installation secrets changed' });
      return c.id;
    }
    const [n] = await tx<{ id: number }[]>`insert into collectors (name, key_hash) values (${EDGE_COLLECTOR}, ${h}) returning id::int`;
    await audit(tx, { actor: { id: null, fullName: 'installation' }, action: 'collector.add', objectType: 'collector', objectId: n!.id, new: { name: EDGE_COLLECTOR, bundled: true } });
    return n!.id;
  });
}

type Sim = 'press' | 'ahu' | 'pump';
interface DemoMachine { code: string; sim: Sim }
export const demoMachines = (env = process.env.HISTORIAN_DEMO_MACHINES ?? 'EQ-CMP-02:press,EQ-AHU-01:ahu,EQ-PWS-01:pump'): DemoMachine[] =>
  env.split(',').map((x) => { const [code, sim] = x.split(':'); return { code: code!.trim(), sim: sim!.trim() as Sim }; });

const CONNECTION: Record<Sim, { name: string; kind: string; endpoint: string; settings: () => Record<string, unknown>; scanMs: number; group: string }> = {
  press: { name: 'Tablet press (OPC UA)', kind: 'opcua', endpoint: 'opc.tcp://127.0.0.1:4840/medhanta/press', settings: () => ({ publish_ms: 1000 }), scanMs: 1000, group: 'Compression' },
  ahu: { name: 'AHU PLC (Modbus)', kind: 'modbus', endpoint: '127.0.0.1:15020', scanMs: 5000, group: 'HVAC',
    settings: () => ({ unit: 1, poll_ms: 2000, heartbeat: 'Heartbeat', map: parseRegisterMap(AHU_REGISTER_MAP) }) },
  pump: { name: 'Utilities gateway (Sparkplug B)', kind: 'mqtt', endpoint: '127.0.0.1:1883', settings: () => ({ topic: 'spBv1.0/Utilities/#', format: 'sparkplug' }), scanMs: 2000, group: 'Utilities' },
};
const ROLES: Record<Sim, Record<string, string>> = {
  press: { BatchId: 'batch_id', Product: 'product', Running: 'run', TurretSpeed: 'speed', GoodCount: 'good_count', RejectCount: 'reject_count', State: 'state' },
  ahu: { FanRunning: 'run' },
  pump: { Running: 'run' },
};
const UNITS: Record<string, string> = { VibRMS: 'mm/s', VibPeak: 'mm/s', BearingTemp: 'degC', MotorCurrent: 'A', DischargePressure: 'bar', SuctionPressure: 'bar', Flow: 'm3/h', Speed: 'rpm' };
const LIMITS: Record<Sim, Record<string, [number | null, number | null, number | null, number | null, number]>> = {   // actionLo, alertLo, alertHi, actionHi, delay
  press: { EjectionForce: [null, null, 450, 600, 120] },
  ahu: { RoomDP: [10, 12, null, null, 60], RoomRH: [30, 35, 55, 60, 300], RoomTemp: [18, 19, 24, 25, 300], Particles05: [null, null, 20000, 35200, 60] },
  pump: { VibRMS: [null, null, 4.5, 7.1, 120], BearingTemp: [null, null, 70, 80, 120] },
};
const CALCS: Record<Sim, (c: string) => { name: string; expression: string; unit: string }[]> = {
  press: (c) => [{ name: `${c}.RejectRate_pct`, unit: '%', expression: `if(rate([${c}.GoodCount], 10) + rate([${c}.RejectCount], 10) > 0, 100 * rate([${c}.RejectCount], 10) / (rate([${c}.GoodCount], 10) + rate([${c}.RejectCount], 10)), 0)` }],
  ahu: (c) => [{ name: `${c}.FilterLoad_pct`, unit: '%', expression: `clamp(100 * ([${c}.FilterDP] - 140) / (450 - 140), 0, 100)` }],
  pump: (c) => [{ name: `${c}.HydraulicPower_kW`, unit: 'kW', expression: `([${c}.DischargePressure] - [${c}.SuctionPressure]) * 100 * [${c}.Flow] / 3600` },
    { name: `${c}.VibRMS_avg15`, unit: 'mm/s', expression: `avg([${c}.VibRMS], 15)` }],
};

/** One step of the demo set-up; safe to run again (each step checks what is already there). */
export async function demoSetup(sql: Sql, master: Master, ml: MlClient | undefined, log: (m: string) => void, links: Links = {}) {
  const [col] = await sql<{ id: number }[]>`select id::int from collectors where name = ${EDGE_COLLECTOR}`;
  if (!col) return 'no bundled collector (HISTORIAN_EDGE_KEY not set)';
  const items = await master.equipment();
  for (const dm of demoMachines()) {
    const eq = items.find((i) => i.code === dm.code && i.active);
    if (!eq) { log(`demo: ${dm.code} not active in master data yet`); continue; }
    let [m] = await sql<{ id: number }[]>`select id::int from machines where item_id = ${eq.itemId}`;
    if (!m) {
      m = await sql.begin(async (tx) => {
        const [r] = await tx<{ id: number }[]>`insert into machines (item_id) values (${eq.itemId}) returning id::int`;
        await audit(tx, { actor: SEED, action: 'machine.add', objectType: 'machine', objectId: r!.id, new: { itemId: eq.itemId, code: eq.code, name: eq.name, version: eq.version }, reason: REASON });
        return r!;
      });
    }
    const cs = CONNECTION[dm.sim];
    let [conn] = await sql<{ id: number }[]>`select id::int from connections where machine_id = ${m.id} and collector_id = ${col.id}`;
    if (!conn) {
      conn = await sql.begin(async (tx) => {
        const settings = cs.settings();
        const [r] = await tx<{ id: number }[]>`insert into connections (collector_id, name, kind, endpoint, settings, machine_id)
          values (${col.id}, ${`${eq.code} ${cs.name}`}, ${cs.kind}, ${cs.endpoint}, ${tx.json(settings as never)}, ${m!.id}) returning id::int`;
        await audit(tx, { actor: SEED, action: 'connection.add', objectType: 'connection', objectId: r!.id, new: { name: cs.name, kind: cs.kind, endpoint: cs.endpoint }, reason: REASON });
        return r!;
      });
    }
    const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from tags where connection_id = ${conn.id}` as unknown as [{ n: number }];
    if (n > 0) continue;
    // Tags come from a browse of the machine, as on the screen (pull, don't type).
    const [job] = await sql<{ id: number; done_at: Date | null; error: string | null; old: boolean; result: { ref: string; name: string; unit: string; dataType: string; description: string }[] | null }[]>`
      select id::int, done_at, error, result, requested_at < now() - interval '9 minutes' as old from browse_jobs where connection_id = ${conn.id} order by id desc limit 1`;
    // no browse yet, or the last one failed or was empty (a Sparkplug device not born yet), or it is stale: ask again
    if (!job || (job.done_at && (job.error || !job.result?.length)) || (!job.done_at && job.old)) {
      await sql`insert into browse_jobs (connection_id) values (${conn.id})`;
      log(`demo: browse requested for ${eq.code}`);
      continue;
    }
    if (!job.done_at) continue;
    await sql.begin(async (tx) => {
      const made: { id: number; name: string }[] = [];
      for (const it of job.result!.filter((x) => x.name !== 'Heartbeat')) {
        const name = `${eq.code}.${it.name.replace(/[^A-Za-z0-9_.:-]+/g, '_')}`;
        const short = it.name;
        const [t] = await tx<{ id: number }[]>`insert into tags (name, connection_id, source_ref, machine_id, tag_group, description, unit, data_type, scan_ms, role)
          values (${name}, ${conn!.id}, ${it.ref}, ${m!.id}, ${cs.group}, ${it.description ?? ''}, ${it.unit || UNITS[short] || ''}, ${it.dataType ?? 'number'},
                  ${cs.scanMs}, ${ROLES[dm.sim][short] ?? ''}) on conflict do nothing returning id`;
        if (t) made.push({ id: t.id, name });
      }
      await audit(tx, { actor: SEED, action: 'tag.import', objectType: 'connection', objectId: conn!.id, new: { tags: made }, reason: REASON });
      for (const c of CALCS[dm.sim](eq.code)) {
        const [t] = await tx<{ id: number }[]>`insert into tags (name, kind, expression, machine_id, tag_group, description, unit, scan_ms)
          values (${c.name}, 'calc', ${c.expression}, ${m!.id}, 'Calculated', 'Calculated (demo seed)', ${c.unit}, 10000) on conflict do nothing returning id`;
        if (t) await audit(tx, { actor: SEED, action: 'tag.calc.add', objectType: 'tag', objectId: t.id, new: c, reason: REASON });
      }
      for (const [short, [aLo, lLo, lHi, aHi, delay]] of Object.entries(LIMITS[dm.sim])) {
        const [t] = await tx<{ id: number }[]>`select id from tags where name = ${`${eq.code}.${short}`}`;
        if (!t) continue;
        await seedSignedLimits(tx, t.id, `${eq.code}.${short}`, { alertLo: lLo, alertHi: lHi, actionLo: aLo, actionHi: aHi, delayS: delay });
      }
    });
    log(`demo: tags imported for ${eq.code}`);
  }
  await demoHistoryAlarms(sql, log);
  await demoCpp(sql, log);
  await demoLab(sql, log);
  if (ml) await demoModels(sql, ml, log, links);
  return 'ok';
}

/** Once, after the simulated history and the limits are in: the alarm engine runs over the whole history, so past
 *  excursions show at once. Those that ended more than 3 days ago are acknowledged by "demo seed"; newer ones wait
 *  for a person. */
const HISTORY_ALARM_PASS = 2;   // 2: pass no longer blocked by newer live alarms
async function demoHistoryAlarms(sql: Sql, log: (m: string) => void) {
  // Once per pass version: the pass adds nothing twice, so a new version (a fix to the alarm engine) runs it once more
  // over the history and only adds what the earlier pass missed.
  const [done] = await sql`select 1 from audit_log where action = 'demo.history_alarms' and new_value->>'pass' = ${String(HISTORY_ALARM_PASS)} limit 1`;
  if (done) return;
  const [h] = await sql<{ oldest: Date | null; limited: number }[]>`select (select min(bucket) from rollup_1h) as oldest,
    (select count(*)::int from signed_limits) as limited`;
  if (!h?.oldest || h.limited === 0 || Date.now() - h.oldest.getTime() < 20 * 86400_000) return;
  const tags = (await sql<{ tag_id: number }[]>`select tag_id from signed_limits`).map((r) => r.tag_id);
  const opened = await runAlarms(sql, Date.now(), { tags, fromMs: h.oldest.getTime() });
  const acked = await sql`insert into alarm_acks (alarm_id, user_id, user_name, comment)
    select a.id, null, ${SEED.fullName}, 'Past excursion in the simulated history (demo seed)' from alarms a
    where a.end_ts < now() - interval '3 days' and not exists (select from alarm_acks k where k.alarm_id = a.id) returning alarm_id`;
  await audit(sql, { actor: SEED, action: 'demo.history_alarms', objectType: 'alarm', new: { pass: HISTORY_ALARM_PASS, opened, acknowledgedBySeed: acked.length }, reason: REASON });
  log(`demo: alarm engine ran over the history: ${opened} alarm changes, ${acked.length} old ones acknowledged by the demo seed`);
}

/** Phase 2 CPV: the press's in-process critical process parameters, marked once as an engineer would on Set-up.
 *  Tablet weight maps to the batch record's "weights" field (TrueBatch reading_v1: its validated range per batch);
 *  ejection force has no spec key, so its validated range is its signed historian action limit. The CPV job then keeps
 *  one row per finished batch x CPP, and the deviation-note job raises notes from action excursions (both on their own). */
const DEMO_CPP: Record<string, string | null> = { TabletWeight: 'weights', EjectionForce: null, MainForce: null };
async function demoCpp(sql: Sql, log: (m: string) => void) {
  const [done] = await sql`select 1 from audit_log where action = 'demo.cpp' limit 1`;
  if (done) return;
  const press = demoMachines().find((d) => d.sim === 'press');
  if (!press) return;
  const tags = await sql<{ id: number; name: string }[]>`select id::int, name from tags where name = any(${Object.keys(DEMO_CPP).map((k) => `${press.code}.${k}`)})`;
  if (tags.length < Object.keys(DEMO_CPP).length) return;              // tags not imported yet
  await sql.begin(async (tx) => {
    for (const t of tags) {
      const key = DEMO_CPP[shortName(t.name)] ?? null;
      await tx`update tags set cpp = true, spec_test_key = ${key}, version = version + 1 where id = ${t.id}`;
      await audit(tx, { actor: SEED, action: 'tag.update', objectType: 'tag', objectId: t.id, new: { cpp: true, specTestKey: key }, reason: `${REASON}; critical process parameter for CPV` });
    }
    await audit(tx, { actor: SEED, action: 'demo.cpp', objectType: 'tag', new: { tags: tags.map((t) => t.name) }, reason: REASON });
  });
  log(`demo: CPP tags marked (${tags.map((t) => t.name).join(', ')})`);
}

/** Once the simulated history is in and summarised: train the models (unapproved) so the ML screens show data. */
async function demoModels(sql: Sql, ml: MlClient, log: (m: string) => void, links: Links = {}) {
  // History summarised = no changed hour left older than 2 h (live data keeps marking the current hours).
  const [h] = await sql<{ oldest: Date | null; dirty: number }[]>`select (select min(bucket) from rollup_1h) as oldest,
    (select count(*)::int from rollup_dirty where hour < now() - interval '2 hours') as dirty`;
  if (!h?.oldest || h.dirty > 0 || Date.now() - h.oldest.getTime() < 20 * 86400_000) {
    log(`demo: models wait for the history summaries (${h?.dirty ?? '?'} hours left)`);
    return;
  }
  const machines = await sql<{ id: number; item_id: string }[]>`select id::int, item_id::text from machines`;
  for (const m of machines) {
    const have = new Set((await sql<{ kind: string }[]>`select distinct kind from models where machine_id = ${m.id}`).map((r) => r.kind));
    const sim = await simOf(sql, m.id);
    if (!sim) continue;
    const from = h.oldest, to = new Date();
    if (['importance', 'mspc', 'pdm'].every((k) => have.has(k)) && (sim !== 'press' || (have.has('golden') && have.has('soft')))) continue;
    try {
      if (!have.has('importance')) {
        const d = await machineData(sql, m.id, new Date(Date.now() - 30 * 86400_000), to, 300);
        const events = await machineEvents(sql, m.id, new Date(Date.now() - 30 * 86400_000), to);
        const r = await ml.call<{ tags: { tag: string }[] }>('/importance', { t: d.t, tags: d.tags, running: d.running, events, top: 10 });
        await storeModel(sql, { machineId: m.id, kind: 'importance', params: { days: 30, seed: true }, body: { ...r, tags: r.tags.map((x) => ({ ...x, tagId: d.names[x.tag] ?? null })), events: events.length,
          stops: events.filter((e) => e.kind === 'stop').length, alarms: events.filter((e) => e.kind === 'alarm').length }, userId: null });
      }
      if (!have.has('mspc')) {
        // demo: the press wears in cycles all the time, so its anomaly model looks at changes against its own last
        // week (sudden faults); the slow wear is the wear watch's job
        const detrend = sim === 'press' ? 7 : DETREND_DAYS_FOR(sim);
        const fitFrom = new Date(from.getTime() + detrend * 86400_000), fitTo = new Date(fitFrom.getTime() + 14 * 86400_000);
        const d = await machineData(sql, m.id, from, fitTo, 300);
        const groups = await productGroups(sql, m.id, d.t);
        const body = await ml.call('/mspc/fit', { t: d.t, tags: d.tags, running: d.running, names: Object.keys(d.tags), step: 300, detrend_days: detrend,
          good: [fitFrom.getTime() / 1000, fitTo.getTime() / 1000], ...(groups ? { groups } : {}) });
        await storeModel(sql, { machineId: m.id, kind: 'mspc', params: { detrendDays: detrend, step: 300, names: d.names, byProduct: !!groups, seed: true }, body, from: fitFrom, to: fitTo, userId: null });
      }
      if (!have.has('pdm')) {
        const watch: Record<string, { tag: string; threshold?: number; thresholdRel?: number; cov?: string; mode: string }> = {
          pump: { tag: 'VibRMS', threshold: 4.5, mode: 'bearing' }, ahu: { tag: 'FilterDP', threshold: 350, mode: 'filter' },
          press: { tag: 'EjectionForce', thresholdRel: 0.6, cov: 'MainForce', mode: 'punch' } };
        const w = watch[sim]!;
        const tags = await sql<{ id: number; name: string }[]>`select id, name from tags where machine_id = ${m.id}`;
        const t = tags.find((x) => shortName(x.name) === w.tag);
        const cov = w.cov ? tags.find((x) => shortName(x.name) === w.cov) : undefined;
        if (t) await storeModel(sql, { machineId: m.id, kind: 'pdm', userId: null, body: { watch: true },
          params: { tagId: t.id, tag: w.tag, threshold: w.threshold ?? null, thresholdRel: w.thresholdRel ?? null, direction: 'up', stat: 'median', covariates: cov ? [cov.id] : [], warnDays: 7, alarmDays: 2, mode: w.mode, seed: true } });
      }
      if (sim === 'press' && !have.has('golden')) {
        for (const product of (await sql<{ product: string }[]>`select distinct product from batches where machine_id = ${m.id} and product <> ''`).map((r) => r.product)) {
          // C3: QA-released (and CoA-approved) batches when TrueBatch knows 3 or more of them, else the first 12 (an
          // engineer pick, said so on the model and on its approval)
          const all = await sql<{ id: number; start: number; end: number; batch_no: string }[]>`select id::int, extract(epoch from start_ts)::float8 as start,
            extract(epoch from end_ts)::float8 as end, batch_no from batches where machine_id = ${m.id} and product = ${product} and end_ts is not null order by start_ts`;
          const { goldenFitFor, goldenSelection } = await import('./routes/ml.js');
          const { releaseState } = await import('./context.js');
          const qa = await releaseState(links, all.map((b) => b.batch_no));
          const released = all.filter((b) => qa?.get(b.batch_no)?.eligible);
          const bs = (released.length >= 3 ? released : all).slice(0, 12);
          if (bs.length < 3) continue;
          const sel = await goldenSelection(sql, links, m.id, product, bs.map((b) => ({ id: b.id, batchNo: b.batch_no })));
          const names = ['MainForce', 'TabletWeight', 'EjectionForce', 'TurretSpeed'];
          const body = await goldenFitFor(sql, ml, m.id, bs, names);
          await storeModel(sql, { machineId: m.id, kind: 'golden', params: { product, best: bs.map((b) => b.id), bestBatchNos: bs.map((b) => b.batch_no), names,
            selection: sel.record, seed: true }, body, userId: null });
        }
      }
      if (sim === 'press' && !have.has('soft')) await demoSoft(sql, ml, m.id, log, links);
      if (!(['importance', 'mspc', 'pdm'].every((k) => have.has(k)) && (sim !== 'press' || have.has('golden')))) {
        await audit(sql, { actor: SEED, action: 'model.train', objectType: 'machine', objectId: m.id, reason: `${REASON}; models left for QA to approve` });
        log(`demo: models trained for machine ${m.id}`);
      }
    } catch (e) {
      log(`demo: models for machine ${m.id} not trained yet: ${(e as Error).message}`);
    }
  }
}

/** C6 DEMO ONLY: the simulated QC lab. Each finished press batch gets a hardness and a dissolution result 4 h after
 *  its end (the lab takes time, so the newest batch shows a prediction before its result), from the batch's mean
 *  running main compression force and the fixed simulated physics (server/demolab.ts = sim/lab.py). Marked DEMO. */
export const DEMO_LAB_DELAY_H = 4;
export async function demoLab(sql: Sql | Tx, log: (m: string) => void, now = Date.now()) {
  const press = demoMachines().find((d) => d.sim === 'press');
  if (!press) return 0;
  const [force] = await sql<{ id: number; machine_id: number }[]>`select id, machine_id::int from tags where name = ${`${press.code}.MainForce`}`;
  if (!force) return 0;
  // only once the history is summarised (the mean force comes from the 1-minute summaries)
  const [dirty] = await sql<{ n: number }[]>`select count(*)::int as n from rollup_dirty where hour < now() - interval '2 hours'`;
  if ((dirty?.n ?? 0) > 0) return 0;
  const products = [...DEMO_PRODUCTS, ...LEGACY_DEMO_PRODUCTS];
  const todo = await sql<{ id: number; batch_no: string; product: string; force: number | null }[]>`
    select b.id::int, b.batch_no, b.product, (select sum(r.avg * r.n) / nullif(sum(r.n), 0) from rollup_1m r
        where r.tag_id = ${force.id} and r.bucket >= b.start_ts and r.bucket < b.end_ts and r.avg > 1) as force
    from batches b where b.machine_id = ${force.machine_id} and b.end_ts is not null and b.end_ts < ${new Date(now - DEMO_LAB_DELAY_H * 3600_000)}
      and b.product = any(${products}) and not exists (select from demo_lab_results d where d.batch_id = b.id) order by b.start_ts limit 500`;
  let n = 0;
  for (const b of todo) {
    if (b.force == null || !(b.force > 1)) continue;
    const recipe = Math.max(DEMO_PRODUCTS.indexOf(b.product), LEGACY_DEMO_PRODUCTS.indexOf(b.product)) % 2;
    const res = demoLabResults(b.batch_no, recipe, b.force);
    for (const key of ['hardness', 'dissolution'] as const) {
      const [name, unit] = DEMO_LAB.TESTS[key]!;
      await sql`insert into demo_lab_results (batch_id, test_key, test_name, value, unit, limit_text)
        values (${b.id}, ${key}, ${`${name} (DEMO simulated lab)`}, ${res[key]}, ${unit}, ${DEMO_LAB.SPEC[key]![recipe]!}) on conflict do nothing`;
    }
    n++;
  }
  if (n) {
    await audit(sql, { actor: SEED, action: 'demo.lab', objectType: 'batch', new: { batches: n, tests: ['hardness', 'dissolution'] }, reason: `${REASON}; simulated QC lab results (DEMO)` });
    log(`demo: simulated lab results for ${n} batches (DEMO)`);
  }
  return n;
}

/** C6 DEMO: soft sensors for hardness and dissolution per product, left for QA to approve (like the other models). */
let softTried = 0;
async function demoSoft(sql: Sql, ml: MlClient, machineId: number, log: (m: string) => void, links: Links) {
  if (Date.now() - softTried < 3600_000) return;       // at most one try an hour (until enough batches have results)
  softTried = Date.now();
  const { trainSoft } = await import('./soft.js');
  const products = (await sql<{ product: string }[]>`select distinct b.product from batches b join demo_lab_results d on d.batch_id = b.id where b.machine_id = ${machineId}`).map((r) => r.product);
  for (const product of products.sort()) {
    for (const key of ['hardness', 'dissolution']) {
      try {
        await trainSoft(sql, ml, links, { machineId, product, source: 'demo', key, actor: SEED, seed: true });
      } catch (e) {
        log(`demo: soft sensor ${key} of ${product} not trained yet: ${(e as Error).message}`);
      }
    }
  }
}

async function simOf(sql: Sql, machineId: number): Promise<Sim | null> {
  const [c] = await sql<{ kind: string }[]>`select kind from connections where machine_id = ${machineId} and collector_id = (select id from collectors where name = ${EDGE_COLLECTOR}) limit 1`;
  return c ? ({ opcua: 'press', modbus: 'ahu', mqtt: 'pump' } as Record<string, Sim>)[c.kind] ?? null : null;
}

/** For the bundled collector on a demo installation: until when to back-fill simulated history (null = not needed). */
export async function seedUntil(sql: Sql, collectorId: number): Promise<number | null> {
  if (process.env.HISTORIAN_DEMO !== '1') return null;
  const [c] = await sql<{ name: string }[]>`select name from collectors where id = ${collectorId}`;
  if (c?.name !== EDGE_COLLECTOR) return null;
  const [r] = await sql<{ conns: number; tagged: number; oldest: Date | null }[]>`
    select (select count(*)::int from connections where collector_id = ${collectorId}) as conns,
      (select count(distinct connection_id)::int from tags where connection_id in (select id from connections where collector_id = ${collectorId})) as tagged,
      (select min(ts) from samples where ts > now() - interval '400 days'
         and tag_id in (select id from tags where connection_id in (select id from connections where collector_id = ${collectorId}))) as oldest`;
  if (!r || r.conns === 0 || r.tagged < r.conns) return null;                     // wait until every connection has its tags
  if (r.oldest && Date.now() - r.oldest.getTime() > 2 * 86400_000) return null;   // history is already there
  return r.oldest ? r.oldest.getTime() - 1000 : Date.now();
}
