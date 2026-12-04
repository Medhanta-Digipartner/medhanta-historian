import type { Sql } from './db.js';
import type { MlClient } from './ml.js';
import { analyzePdm, scoreGolden, scoreMspc } from './routes/ml.js';
import { closeWearFindings, recommend, type PdmResult } from './maintenance.js';
import { runSoft } from './soft.js';

// Scoring jobs: only APPROVED models (signed) make findings. A finding is a suggestion for a person, never an action.
//   anomaly: every 5 min, last 6 h scored; an alarm episode becomes (or extends) an 'anomaly' finding with the
//            tags that contributed most.
//   pdm:     every hour; status warn/alarm becomes a 'pdm' finding with the remaining-life estimate.
//   soft:    every 5 min the running batch's predicted lab result (server/soft.ts); out of spec = a 'soft' finding.
//   golden:  when a batch ends (and every 15 min for the running batch) a deviation becomes a 'golden' finding.

type Row = { id: number; machine_id: number; kind: string; version: number; params: Record<string, unknown>; body: Record<string, unknown>; approved_signature_id: number | null };
type Log = (m: string, e?: unknown) => void;
const plantDay = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: process.env.DISPLAY_TZ ?? 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' })
  .format(d).replace(/\bSept\b/, 'Sep');
const backscored = new Set<number>();

async function latestApproved(sql: Sql, kind: string) {
  return sql<Row[]>`select distinct on (machine_id, coalesce(params->>'tagId', ''), coalesce(params->>'product', '')) *
    from models where kind = ${kind} and approved_signature_id is not null
    order by machine_id, coalesce(params->>'tagId', ''), coalesce(params->>'product', ''), version desc`;
}

/** Opens a finding, or extends the open one of the same model and kind when it overlaps (within 1 h). */
async function upsertFinding(sql: Sql, f: { machineId: number; kind: string; modelId: number; start: Date; last: Date; severity: string; title: string; detail: unknown }) {
  const [open] = await sql<{ id: number }[]>`select id::int from findings where model_id = ${f.modelId} and kind = ${f.kind} and closed_at is null
    and last_ts > ${new Date(f.start.getTime() - 3600_000)} order by last_ts desc limit 1`;
  if (open) {
    await sql`update findings set last_ts = greatest(last_ts, ${f.last}), severity = ${f.severity}, title = ${f.title}, detail = ${sql.json(f.detail as never)} where id = ${open.id}`;
    return open.id;
  }
  const [r] = await sql<{ id: number }[]>`insert into findings (machine_id, kind, model_id, start_ts, last_ts, severity, title, detail)
    values (${f.machineId}, ${f.kind}, ${f.modelId}, ${f.start}, ${f.last}, ${f.severity}, ${f.title}, ${sql.json(f.detail as never)}) returning id::int`;
  return r!.id;
}

export async function runAnomaly(sql: Sql, ml: MlClient, now = Date.now()) {
  let n = 0;
  for (const m of await latestApproved(sql, 'mspc')) {
    // A newly approved model first looks back 7 days (findings show at once), then the last 6 h each run.
    const [seen] = await sql`select 1 from findings where model_id = ${m.id} limit 1`;
    const back = seen || backscored.has(m.id) ? 6 * 3600_000 : 7 * 86400_000;
    backscored.add(m.id);
    const r = await scoreMspc(sql, ml, m, new Date(now - back), new Date(now));
    for (const e of r.episodes ?? []) {
      // contributions at the episode's worst point say which tags moved
      const at = (e.start + e.end) / 2;
      const c = await scoreMspc(sql, ml, m, new Date(e.start * 1000 - 3600_000), new Date(e.end * 1000 + 300_000), at)
        .then((x) => (x as { contributions?: { t2: number[]; spe: number[] } }).contributions).catch(() => undefined);
      const names = Object.keys(m.params.names as Record<string, number>);
      const top = c ? names.map((nm, i) => ({ tag: nm, c: (c.spe[i] ?? 0) + (c.t2[i] ?? 0) })).sort((a, b) => b.c - a.c).slice(0, 3) : [];
      await upsertFinding(sql, { machineId: m.machine_id, kind: 'anomaly', modelId: m.id, start: new Date(e.start * 1000), last: new Date(e.end * 1000),
        severity: 'warning', title: `Unusual running${top.length ? `: ${top.map((x) => x.tag).join(', ')}` : ''}`,
        detail: { episode: e, top, modelVersion: m.version } });
      n++;
    }
  }
  return n;
}

export async function runPdm(sql: Sql, ml: MlClient) {
  let n = 0;
  for (const m of await latestApproved(sql, 'pdm')) {
    const r = await analyzePdm(sql, ml, m, true) as PdmResult;
    await recommend(sql, m, r);                     // the maintenance recommendation (what, by when, why)
    // a part change seen in the data (the signal stepped down) supersedes the wear findings of the old part
    if (r.reset_at) await sql.begin((tx) => closeWearFindings(tx, m.id, new Date(r.reset_at! * 1000),
      `superseded: part change seen in the data on ${plantDay(new Date(r.reset_at! * 1000))} (the signal stepped down)`));
    if (r.status !== 'warn' && r.status !== 'alarm') continue;
    const tag = String(m.params.tag);
    const span = (d: number) => (d < 2 ? `${Math.max(1, Math.round(d * 24))} h` : `${d.toFixed(1)} days`);
    const rul = r.rul_days != null && r.rul_days > 0 ? `about ${span(r.rul_days)} left` : 'at or past its failure threshold';
    await upsertFinding(sql, { machineId: m.machine_id, kind: 'pdm', modelId: m.id, start: new Date((r.onset ?? Date.now() / 1000) * 1000), last: new Date(),
      severity: r.status === 'alarm' ? 'alarm' : 'warning', title: r.rul_days === 0 ? `Wear: ${tag} ${rul}` : `Wear: ${tag} trending to its limit (${rul})`, detail: r });
    n++;
  }
  return n;
}

const goldenDone = new Set<string>();
export async function runGolden(sql: Sql, ml: MlClient) {
  let n = 0;
  for (const m of await latestApproved(sql, 'golden')) {
    const bs = await sql<{ id: number; batch_no: string; end_ts: Date | null }[]>`select id::int, batch_no, end_ts from batches
      where machine_id = ${m.machine_id} and product = ${String(m.params.product)} and start_ts > now() - interval '2 days' order by start_ts`;
    for (const b of bs) {
      const key = `${m.id}:${b.id}`;
      if (goldenDone.has(key)) continue;
      let r: { score: { deviates: boolean; distance: number } | null };
      try {
        r = await scoreGolden(sql, ml, m, b.id) as typeof r;
      } catch {
        if (b.end_ts) goldenDone.add(key);           // e.g. a batch too short to score: skip it, go on with the others
        continue;
      }
      if (b.end_ts) goldenDone.add(key);
      if (!r.score?.deviates) continue;
      await upsertFinding(sql, { machineId: m.machine_id, kind: 'golden', modelId: m.id, start: new Date(), last: new Date(),
        severity: 'warning', title: `Batch ${b.batch_no} is off the golden profile`, detail: { batchId: b.id, ...r.score } });
      n++;
    }
  }
  return n;
}

export function mlJobs(sql: Sql, ml: MlClient, _log: Log) {
  return [
    { name: 'ml.anomaly', everyMs: 2 * 60_000, run: () => runAnomaly(sql, ml) },
    { name: 'ml.pdm', everyMs: 10 * 60_000, run: () => runPdm(sql, ml) },
    { name: 'ml.golden', everyMs: 15 * 60_000, run: () => runGolden(sql, ml) },
    { name: 'ml.soft', everyMs: 5 * 60_000, run: () => runSoft(sql, ml) },
  ];
}
