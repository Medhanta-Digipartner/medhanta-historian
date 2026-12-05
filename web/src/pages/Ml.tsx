import { useEffect, useMemo, useState } from 'react';
import { get, post } from '../api.js';
import { days, num, when, tagLabel } from '../fmt.js';
import { Chart, type ChartSeries } from '../components/Chart.js';
import { SignDialog } from '../components/Sign.js';
import { can, type Me } from '../App.js';
import { kindOf } from '../kind.js';
import { RecBox, type Rec } from '../components/Rec.js';
import { SOFT_ADVISORY, SoftScatter, sourceText, type SoftSpec, type SoftValidation } from '../components/Soft.js';
import { serverNow, serverNowMs } from '../clock.js';
import { editionName } from '../../../shared/editions.js';

interface Model { id: number; machineId: number; kind: string; version: number; params: Record<string, unknown>; from: string | null; to: string | null; createdAt: string;
  createdBy: string | null; approvedBy: string | null; approvedAt: string | null; importance: { tags: { tag: string; tagId: number | null; score: number; reason: string;
  parts: { alive: number; relation: number; model: number | null } }[]; model_auc: number | null; events: number; stops?: number; alarms?: number } | null;
  soft?: { names: string[]; leftOut?: string[]; components: number; n: number; halfwidth: number; tags: { tag: string; vip: number | null; effectPerSd: number | null }[]; validation: SoftValidation } }
interface Finding { id: number; machineId: number; kind: string; severity: string; title: string; start: string; last: string; detail: Record<string, unknown> }
const DAY = 86400_000;

export function MlPage({ me, params }: { me: Me; params: URLSearchParams }) {
  const [machines, setMachines] = useState<{ id: number; code: string; name: string; type: string | null }[]>([]);
  const [machine, setMachine] = useState<number | null>(Number(params.get('machine')) || null);
  const [models, setModels] = useState<Model[]>([]);
  const [findings, setFindings] = useState<Finding[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [sign, setSign] = useState<Model | null>(null);
  const [recs, setRecs] = useState<Rec[]>([]);
  const [closing, setClosing] = useState<Finding | null>(null);
  const reload = () => machine && Promise.all([get<Model[]>(`/api/models?machineId=${machine}`).then(setModels), get<Finding[]>(`/api/findings?machineId=${machine}`).then(setFindings),
    get<Rec[]>(`/api/maintenance?machineId=${machine}`).then(setRecs)]);
  useEffect(() => { get<typeof machines>('/api/machines').then((m) => { setMachines(m); if (!machine && m[0]) setMachine(m[0].id); }); }, []);
  useEffect(() => { void reload(); }, [machine]);
  const run = async (label: string, f: () => Promise<unknown>) => {
    setBusy(label); setErr(null);
    try { await f(); await reload(); } catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  };
  const latest = (kind: string) => models.filter((m) => m.kind === kind).sort((a, b) => b.version - a.version)[0];
  const imp = latest('importance');
  const mspc = latest('mspc');
  const pdms = Object.values(Object.fromEntries(models.filter((m) => m.kind === 'pdm').sort((a, b) => a.version - b.version).map((m) => [String(m.params.tagId), m])));
  const goldens = Object.values(Object.fromEntries(models.filter((m) => m.kind === 'golden').sort((a, b) => a.version - b.version).map((m) => [String(m.params.product), m])));
  const softs = Object.values(Object.fromEntries(models.filter((m) => m.kind === 'soft').sort((a, b) => a.version - b.version)
    .map((m) => [`${String(m.params.product)}|${String(m.params.source)}|${String(m.params.key)}`, m])));
  const mtype = machines.find((m) => m.id === machine)?.type;
  const approveBtn = (m: Model) => m.approvedBy ? <span className="chip chip-ok">approved by {m.approvedBy}, {when(m.approvedAt)}</span>
    : <>{<span className="chip chip-warn">not approved: makes no findings yet</span>}{can(me, 'historian.model.approve') && <button className="primary" onClick={() => setSign(m)}>Approve (sign)</button>}</>;
  return (
    <>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <h1 style={{ margin: 0 }}>ML insights</h1>
        <div className="pill-row">{machines.map((m) => <button key={m.id} className={m.id === machine ? 'on' : ''} onClick={() => setMachine(m.id)}>{m.code}</button>)}</div>
      </div>
      <p className="muted small">Explainable methods only (PCA with T² and SPE, Isolation Forest as second opinion, trend fits, dynamic time warping), CPU only. Every finding is a suggestion
        for a person; a model makes findings only after a signed approval. Validation on the simulated plant: ml/VALIDATION.md.</p>
      {err && <p className="error">{err}</p>}
      {findings.length > 0 && <div className="card"><h2>Open findings</h2>{findings.map((f) => <div key={f.id} className={`finding ${f.severity}`}>
        <b>{f.title}</b><span className="small muted">{f.kind} · {when(f.start)} – {when(f.last)}</span>
        <TopTags detail={f.detail} />
        {can(me, 'historian.alarm.ack') && <span><button onClick={() => setClosing(f)}>Close</button></span>}
      </div>)}</div>}

      <div className="grid2">
        <div className="card">
          <div className="card-head"><h2>Tags that matter</h2>
            {can(me, 'historian.model.train') && <button disabled={!!busy} onClick={() => run('imp', () => post('/api/ml/importance', { machineId: machine, days: 30 }))}>{busy === 'imp' ? 'Ranking ...' : 'Rank again (30 days)'}</button>}</div>
          {!imp?.importance && <p className="muted">{can(me, 'historian.model.train') ? 'Not ranked yet: press Rank.' : 'Not ranked yet (an engineer runs the ranking).'}</p>}
          {imp?.importance && <>
            <p className="muted small">Ranked {when(imp.createdAt)} from {imp.importance.stops != null ? `${imp.importance.stops} stops and ${imp.importance.alarms} alarms` : `${imp.importance.events} stops and alarms`} in the last 30 days. Score = alive (the signal moves) + relation to stops/alarms (mutual information)
              + tree-model importance{imp.importance.model_auc != null ? ` (model AUC ${imp.importance.model_auc.toFixed(2)})` : ''}.</p>
            {imp.importance.tags.map((t, i) => <div key={t.tag} style={{ marginBottom: 8 }}>
              <div className="row" style={{ margin: 0, justifyContent: 'space-between' }}><b>{i + 1}. {tagLabel(t.tag)}</b><span className="muted small">{t.score.toFixed(2)}</span></div>
              <div className="bar-h"><i style={{ width: `${Math.round(t.score * 100)}%` }} /></div>
              <div className="small muted">{t.reason}</div></div>)}
          </>}
        </div>
        <AnomalyCard machine={machine} model={mspc} me={me} busy={busy} run={run} approveBtn={approveBtn} />
      </div>

      <h2 style={{ margin: '24px 0 10px' }}>Wear and remaining life</h2>
      <div className="grid2">
        {pdms.map((m) => <PdmCard key={m.id} model={m} approveBtn={approveBtn} rec={recs.find((r) => r.modelId === m.id)} canPlan={can(me, 'historian.maintenance.plan')} onChange={() => void reload()} />)}
        {can(me, 'historian.model.train') && machine && <WatchForm machine={machine} onDone={() => void reload()} />}
      </div>

      {kindOf(mtype ?? null, machines.find((m) => m.id === machine)?.code) === 'press' && <>
        <h2 style={{ margin: '24px 0 10px' }}>Golden batch</h2>
        <div className="grid2">
          {goldens.map((m) => <div key={m.id} className="card"><h2>{String(m.params.product)} · v{m.version}</h2>
            <p className="small">From {(m.params.best as number[]).length} batches{m.params.bestBatchNos ? ` (${(m.params.bestBatchNos as string[]).join(', ')})` : ''}; tags {(m.params.names as string[]).join(', ')}.
              {(m.params.selection as { rule?: string; note?: string } | undefined)?.note ? <span className={`chip ${(m.params.selection as { rule: string }).rule === 'qa-released' ? 'chip-ok' : 'chip-warn'} wrap`}>{(m.params.selection as { note: string }).note}</span> : null}</p>
            <div className="row inline-row">{approveBtn(m)}<a className="button" href={`#/batches?machine=${machine}`}>Compare batches</a></div></div>)}
          {can(me, 'historian.model.train') && machine && <GoldenForm machine={machine} onDone={() => void reload()} />}
        </div>
      </>}
      <h2 style={{ margin: '24px 0 10px' }}>Soft sensors (predicted lab results)</h2>
      <p className="muted small">{SOFT_ADVISORY} A soft sensor learns a lab result (hardness, dissolution, assay, LOD ...) of a product's batches from the process tags, and predicts
        it while the batch runs. It is tested on the newest 25 % of the batches, held out; only a model that passed can be approved, and only an approved one predicts.</p>
      <div className="grid2">
        {softs.map((m) => <SoftCard key={m.id} model={m} me={me} onSign={() => setSign(m)} />)}
        {can(me, 'historian.model.train') && machine && <SoftForm machine={machine} onDone={() => void reload()} />}
        {!softs.length && !can(me, 'historian.model.train') && <p className="muted">No soft sensor yet (an engineer trains one; QA approves it here).</p>}
      </div>
      {closing && <CloseFinding finding={closing} onClose={() => setClosing(null)}
        onDone={(reason) => { setClosing(null); void run('close', () => post(`/api/findings/${closing.id}/close`, { reason })); }} />}
      {sign && <SignDialog action="model.approve" payload={{ modelId: sign.id }} title={sign.kind === 'soft' ? `Approve soft sensor v${sign.version} (${String(sign.params.testName)} of ${String(sign.params.product)}) for use: predictions start after approval; ADVISORY, predicted, not a release result` : `Approve ${sign.kind} model v${sign.version} for use (findings start after approval)`} onClose={() => setSign(null)} />}
    </>
  );
}

function CloseFinding({ finding, onClose, onDone }: { finding: Finding; onClose: () => void; onDone: (reason: string) => void }) {
  const [reason, setReason] = useState('');
  return <div className="overlay" onClick={onClose}><div className="card dialog" onClick={(e) => e.stopPropagation()}>
    <h2>Close the finding</h2><p className="small"><b>{finding.title}</b><br /><span className="muted">{when(finding.start)} – {when(finding.last)}</span></p>
    <label>Reason (what was checked or done)<textarea value={reason} onChange={(e) => setReason(e.target.value)} /></label>
    <div className="actions"><button onClick={onClose}>Cancel</button><button className="primary" disabled={reason.trim().length < 3} onClick={() => onDone(reason.trim())}>Close finding</button></div>
  </div></div>;
}

function AnomalyCard({ machine, model, me, busy, run, approveBtn }: { machine: number | null; model?: Model; me: Me; busy: string | null;
  run: (l: string, f: () => Promise<unknown>) => Promise<void>; approveBtn: (m: Model) => JSX.Element }) {
  const [days, setDays] = useState(7);
  const [score, setScore] = useState<{ t: number[]; t2: (number | null)[]; spe: (number | null)[]; t2_limit: Record<string, number>; spe_limit: Record<string, number>;
    episodes: { start: number; end: number }[]; names: string[] } | null>(null);
  const [contrib, setContrib] = useState<{ t: number; t2: number[]; spe: number[] } | null>(null);
  const [train, setTrain] = useState(false);
  const [from, setFrom] = useState(() => new Date(serverNowMs() - 44 * DAY).toISOString().slice(0, 10));
  const [to, setTo] = useState(() => new Date(serverNowMs() - 30 * DAY).toISOString().slice(0, 10));
  useEffect(() => {
    setScore(null); setContrib(null);
    if (!model) return;
    get<typeof score>(`/api/ml/mspc/${model.id}/score?from=${new Date(serverNowMs() - days * DAY).toISOString()}&to=${serverNow().toISOString()}`).then(setScore).catch(() => {});
  }, [model?.id, days]);
  const pick = (t: number) => model && get<{ contributions?: { t: number; t2: number[]; spe: number[] } }>(`/api/ml/mspc/${model.id}/score?from=${new Date(t * 1000 - 3600_000).toISOString()}&to=${new Date(t * 1000 + 600_000).toISOString()}&at=${t}`)
    .then((r) => setContrib(r.contributions ?? null));
  const series: ChartSeries[] = useMemo(() => {
    if (!score) return [];
    const lim2 = Math.max(...Object.values(score.t2_limit)), limq = Math.max(...Object.values(score.spe_limit));
    return [{ label: 'T² / limit', t: score.t, v: score.t2.map((x) => (x == null ? null : x / lim2)), color: '#1f63b8' },
      { label: 'SPE / limit', t: score.t, v: score.spe.map((x) => (x == null ? null : x / limq)), color: '#e8500f' }];
  }, [score]);
  const bars = contrib && score ? score.names.map((n, i) => ({ n, v: Math.abs(contrib.spe[i] ?? 0) + Math.abs(contrib.t2[i] ?? 0) })).sort((a, b) => b.v - a.v) : [];
  const maxBar = Math.max(...bars.map((b) => b.v), 1e-9);
  return (
    <div className="card">
      <div className="card-head"><h2>Anomaly detection</h2>
        <div className="pill-row">{[1, 7, 30].map((d) => <button key={d} className={days === d ? 'on' : ''} onClick={() => setDays(d)}>{d}d</button>)}</div></div>
      {!model && <p className="muted">{can(me, 'historian.model.train') ? 'No model yet. Train one on a normal period below.' : 'No model yet. An engineer trains one on a normal period; you approve it here.'}</p>}
      {model && <>
        <div className="row" style={{ margin: 0 }}>{approveBtn(model)}<span className="muted small">v{model.version}, normal period {when(model.from)} – {when(model.to)}{model.params.byProduct ? ', one model per product' : ''}</span></div>
        {series.length > 0 && <Chart series={series} height={240} yLabel="score / 99 % limit" lines={[{ value: 1, color: '#c0352b', label: 'limit (99 %)' }]}
          ranges={score!.episodes.map((e) => ({ from: e.start, to: e.end, color: '#c0352b22' }))} onPick={pick} />}
        <p className="muted small">T²: the combination of tags is unusual inside the normal pattern. SPE: the tags no longer move together as normal. Above 1 = beyond the 99 % limit;
          shaded = alarm episodes (3 of 6 five-minute windows over a limit). Click a point to see which tags caused it.</p>
        {contrib && <div><b className="small">Which tags caused it at {when(contrib.t * 1000)}</b>
          {bars.map((b) => <div key={b.n} className="small"><span style={{ display: 'inline-block', width: 130 }}>{b.n}</span>
            <span className="bar-h" style={{ display: 'inline-block', width: '55%', verticalAlign: 'middle' }}><i style={{ width: `${(b.v / maxBar) * 100}%` }} /></span></div>)}</div>}
      </>}
      {can(me, 'historian.model.train') && (train ? <div className="row">
        <label>Normal from<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label>to<input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        <button className="primary" disabled={!!busy} onClick={() => run('mspc', () => post('/api/ml/mspc/train', { machineId: machine, from, to }).then(() => setTrain(false)))}>{busy === 'mspc' ? 'Training ...' : 'Train'}</button>
        <button onClick={() => setTrain(false)}>Cancel</button></div> : <div><button onClick={() => setTrain(true)}>Train a new model</button></div>)}
    </div>
  );
}

function PdmCard({ model, approveBtn, rec, canPlan, onChange }: { model: Model; approveBtn: (m: Model) => JSX.Element; rec?: Rec; canPlan: boolean; onChange: () => void }) {
  const [r, setR] = useState<{ status: string; rul_days: number | null; rul_range_days: (number | null)[] | null; rate_days?: number | null; threshold: number | null; note?: string; onset: number | null;
    series?: { t: number[]; value: (number | null)[] }; reset_at?: number | null; curve?: { t: number[]; value: (number | null)[] }; baseline?: { median: number } | null;
    series_corrected?: boolean; progress?: number | null } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let stop = false;
    const load = () => get<typeof r>(`/api/ml/pdm/${model.id}`).then((x) => { if (!stop) { setR(x); setErr(null); } })
      .catch((e: { status?: number; message: string }) => { if (stop) return; setErr(e.status === 503 || e.status === 502 ? 'busy' : e.message); setTimeout(load, 20_000); });
    load();
    return () => { stop = true; };
  }, [model.id]);
  const p = model.params as { tag: string; threshold: number | null; thresholdRel: number | null; stat: string };
  const chip = { normal: 'chip-ok', watch: 'chip-info', warn: 'chip-warn', alarm: 'chip-bad', insufficient_data: '' }[r?.status ?? ''] ?? '';
  const series: ChartSeries[] = r?.series ? [{ label: r.series_corrected ? `${tagLabel(p.tag)} (corrected for product)` : tagLabel(p.tag), t: r.series.t, v: r.series.value, color: '#e8500f' },
    ...(r.curve ? [{ label: 'trend + forecast', t: r.curve.t, v: r.curve.value, color: '#6b46c1', dash: true }] : [])] : [];
  return (
    <div className="card">
      <div className="card-head"><h2>{tagLabel(p.tag)}{p.stat === 'cv' ? ' (scatter)' : ''}</h2>{r && <span className={`chip ${chip}`}>{r.status.replace('_', ' ')}</span>}</div>
      {!r && (!err || err === 'busy') && <p className="muted small">Calculating… the ML worker is busy; this card fills in by itself.</p>}
      {err && err !== 'busy' && <p className="error small">{err}</p>}
      {r && <p style={{ margin: 0 }}>{r.rul_days === 0 ? <b>At or past the failure threshold: plan the repair now.</b> : r.rul_days != null ? <>Remaining life about <b>{days(r.rul_days)}</b>{r.rul_range_days ? ` (likely ${days(r.rul_range_days[0])} – ${r.rul_range_days[1] == null ? 'longer' : days(r.rul_range_days[1])})` : ''}</>
        : r.rate_days != null ? <>Degrading; at the current rate about <b>{days(r.rate_days)}</b> to the threshold <span className="muted small">(sooner if the wear speeds up; a remaining-life estimate comes at 10 % of the way{r.progress != null && r.progress >= 0 ? `, now ${Math.floor(100 * r.progress + 1e-9)} %` : ''})</span></>
        : r.note ?? (r.status === 'normal' ? 'No wear trend.' : '')}
        {r.onset ? <span className="muted small"> · wear started about {when(r.onset * 1000)}</span> : null}
        {r.reset_at ? <span className="muted small"> · counted from the part change on {when(r.reset_at * 1000)}</span> : null}</p>}
      {rec && <RecBox rec={rec} canPlan={canPlan} onChange={onChange} />}
      {!rec && r && r.status !== 'normal' && !model.approvedBy && <p className="muted small">A maintenance recommendation appears here once the watch is approved.</p>}
      {series.length > 0 && <Chart series={series} height={200} yLabel={tagLabel(p.tag)} lines={r?.threshold != null ? [{ value: r.threshold, color: '#c0352b', label: `failure threshold ${num(r.threshold)}` }] : []} />}
      <div className="row" style={{ margin: 0 }}>{approveBtn(model)}<span className="muted small">threshold {p.threshold != null ? num(p.threshold) : `+${(p.thresholdRel ?? 0) * 100}% over normal`}</span></div>
    </div>
  );
}

function WatchForm({ machine, onDone }: { machine: number; onDone: () => void }) {
  const [tags, setTags] = useState<{ id: number; name: string; unit: string; dataType: string }[]>([]);
  const [tagId, setTagId] = useState<number | ''>('');
  const [thr, setThr] = useState('');
  const [mode, setMode] = useState('');
  const [modes, setModes] = useState<{ key: string; name: string }[]>([]);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { get<typeof modes>('/api/failure-modes').then(setModes).catch(() => {}); }, []);
  useEffect(() => { get<typeof tags>(`/api/tags?machineId=${machine}`).then((t) => setTags(t.filter((x) => x.dataType === 'number'))); }, [machine]);
  const save = async () => {
    try {
      const rel = thr.trim().endsWith('%');
      await post('/api/ml/pdm/watch', { tagId, threshold: rel ? null : Number(thr), thresholdRel: rel ? Number(thr.replace('%', '')) / 100 : null, ...(mode ? { mode } : {}) });
      setThr(''); setTagId(''); onDone();
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <div className="card"><h2>Watch a tag for wear</h2>
      <p className="muted small">Pick a signal that rises as a part wears (vibration, current, filter dP, ejection force) and its failure threshold from engineering (a value, or a % rise like 60%).
        The trend and remaining life come from the data.</p>
      <label>Tag<select value={tagId} onChange={(e) => setTagId(Number(e.target.value))}><option value="">Pick</option>{tags.map((t) => <option key={t.id} value={t.id}>{tagLabel(t.name)} ({t.unit})</option>)}</select></label>
      <label>Failure mode (what to recommend)<select value={mode} onChange={(e) => setMode(e.target.value)}><option value="">guess from the tag</option>{modes.map((m) => <option key={m.key} value={m.key}>{m.name}</option>)}</select></label>
      <label>Failure threshold<input value={thr} onChange={(e) => setThr(e.target.value)} placeholder="e.g. 7.1 or 60%" /></label>
      {err && <p className="error small">{err}</p>}
      <div><button className="primary" disabled={!tagId || !thr} onClick={save}>Start watching</button></div>
    </div>
  );
}

interface Cand { id: number; batchNo: string; source: string; edition?: string | null; start: string; end: string; qa: { known: boolean; released: boolean; status: string | null; coa: string | null; eligible: boolean } | null }
function GoldenForm({ machine, onDone }: { machine: number; onDone: () => void }) {
  const [products, setProducts] = useState<string[]>([]);
  const [product, setProduct] = useState('');
  const [c, setC] = useState<{ rows: Cand[]; eligible: number; rule: string } | null>(null);
  const [sel, setSel] = useState<number[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { get<{ product: string; end: string | null }[]>(`/api/batches?machineId=${machine}&limit=300`).then((b) => {
    const ps = [...new Set(b.filter((x) => x.end && x.product).map((x) => x.product))]; setProducts(ps); setProduct(ps[0] ?? ''); }); }, [machine]);
  // C3: the candidates with their QA state; with 3 or more QA-released batches only those can be picked (pre-ticked)
  useEffect(() => { setC(null); setSel([]); if (product) get<NonNullable<typeof c>>(`/api/ml/golden/candidates?machineId=${machine}&product=${encodeURIComponent(product)}`).then((x) => {
    setC(x); if (x.eligible >= 3) setSel(x.rows.filter((r) => r.qa?.eligible).slice(0, 12).map((r) => r.id)); }); }, [machine, product]);
  const strict = (c?.eligible ?? 0) >= 3;
  const save = async () => {
    setBusy(true); setErr(null);
    try { await post('/api/ml/golden/train', { machineId: machine, best: sel }); setSel([]); onDone(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const qaText = (r: Cand) => !r.qa ? '' : !r.qa.known ? 'not in TrueBatch' : `${editionName(r.edition)}: ${r.qa.released ? 'released' : r.qa.status ?? 'not released'}${r.qa.coa ? ` · CoA ${r.qa.coa}` : ''}`;
  return (
    <div className="card"><h2>Make a golden batch</h2>
      <p className="muted small">The golden batch is made from QA-released batches with an approved release CoA (read from TrueBatch and LIMS). {c?.rule}
        It is used for comparisons only after QA approves it with an e-signature.</p>
      <div className="pill-row">{products.map((p) => <button key={p} className={p === product ? 'on' : ''} onClick={() => setProduct(p)}>{p}</button>)}</div>
      <div className="tagpick" style={{ maxHeight: 220 }}>{(c?.rows ?? []).map((b) => <label key={b.id} className="check">
        <input type="checkbox" checked={sel.includes(b.id)} disabled={strict && !b.qa?.eligible}
          onChange={() => setSel((s) => (s.includes(b.id) ? s.filter((x) => x !== b.id) : [...s, b.id]))} />{b.batchNo} <span className="muted small">{when(b.start)}</span>
        {b.qa && <span className={`chip ${b.qa.eligible ? 'chip-ok' : 'chip-warn'} small`}>{qaText(b)}</span>}</label>)}</div>
      {err && <p className="error small">{err}</p>}
      <div><button className="primary" disabled={sel.length < 3 || busy} onClick={save}>{busy ? 'Building ...' : `Build from ${sel.length} batches`}</button></div>
    </div>
  );
}

function SoftCard({ model, me, onSign }: { model: Model; me: Me; onSign: () => void }) {
  const p = model.params as { product: string; source: string; testName: string; unit: string; pairs: number; spec: SoftSpec | null; demo?: boolean };
  const s = model.soft;
  const v = s?.validation ?? {};
  const pct = (x: number | undefined) => (x == null ? '-' : `${Math.round(x * 100)} %`);
  const maxVip = Math.max(...(s?.tags ?? []).map((t) => t.vip ?? 0), 1e-9);
  return <div className="card">
    <div className="card-head"><h2>{p.testName} · {p.product} · v{model.version}</h2>{p.demo && <span className="chip chip-warn">DEMO</span>}</div>
    <p className="small">Learnt from {p.pairs} batches with {sourceText(p.source, p.demo)}{p.spec ? `; spec ${p.spec.text} (${p.spec.ref})` : '; no spec found'}.
      PLS, {s?.components ?? '-'} component(s), tags: {s?.names.join(', ')}.{s?.leftOut?.length ? ` Left out (set points, they do not move between batches): ${s.leftOut.join(', ')}.` : ''}</p>
    <table className="register small"><tbody>
      <tr><td>Held-out batches (newest 25 %)</td><td><b>{v.n_test ?? '-'}</b> <span className="muted">(fitted on {v.n_train ?? '-'})</span></td></tr>
      <tr><td>Typical error (RMSE)</td><td><b>{num(v.rmse, p.unit)}</b> <span className="muted">(always predicting the average: {num(v.rmse_if_average)}; bias {num(v.bias)})</span></td></tr>
      <tr><td>R² on held-out batches</td><td><b>{num(v.r2)}</b></td></tr>
      <tr><td>Inside the 90 % interval (± {num(v.halfwidth)})</td><td><b>{pct(v.coverage)}</b></td></tr>
      {v.spec_agree != null && <tr><td>In / out of spec call agrees with the lab</td><td><b>{pct(v.spec_agree)}</b>
        <span className="muted"> · out of spec at the lab: {v.out_actual}, predicted out: {v.out_caught}; predicted out but in spec: {v.false_out}</span></td></tr>}
    </tbody></table>
    <b className="small">Held-out batches: predicted against the lab (band: 90 % interval)</b>
    <SoftScatter v={v} unit={p.unit} spec={p.spec} />
    <div>{(s?.tags ?? []).slice(0, 6).map((t) => <div key={t.tag} className="small"><b>{tagLabel(t.tag)}</b> <span className="muted">{t.effectPerSd != null ? `${t.effectPerSd >= 0 ? '+' : ''}${num(t.effectPerSd)} per sd` : ''}</span>
        <div className="bar-h"><i style={{ width: `${Math.round(((t.vip ?? 0) / maxVip) * 100)}%` }} /></div></div>)}
        <span className="muted small">Bars: how much each tag matters (VIP). Per sd: how far one standard deviation of the tag moves the prediction.</span></div>
    {v.passed === false ? <p><span className="chip chip-bad wrap">did not pass its held-out validation ({v.rule}): it cannot be approved</span></p>
      : <div className="row inline-row">{model.approvedBy ? <span className="chip chip-ok">approved by {model.approvedBy}, {when(model.approvedAt)}</span>
        : <><span className="chip chip-warn">not approved: predicts nothing yet</span>{can(me, 'historian.model.approve') && <button className="primary" onClick={onSign}>Approve (sign)</button>}</>}</div>}
  </div>;
}

interface SoftTest { source: string; key: string; name: string; unit: string; pairs: number; limitText: string | null }
function SoftForm({ machine, onDone }: { machine: number; onDone: () => void }) {
  const [products, setProducts] = useState<string[]>([]);
  const [product, setProduct] = useState('');
  const [t, setT] = useState<{ tests: SoftTest[]; minPairs: number; batches: number; links: { lims: boolean; truebatch: boolean }; names: string[] } | null>(null);
  const [pick, setPick] = useState<SoftTest | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { get<{ product: string; end: string | null }[]>(`/api/batches?machineId=${machine}&limit=300`).then((b) => {
    const ps = [...new Set(b.filter((x) => x.end && x.product).map((x) => x.product))]; setProducts(ps); setProduct(ps[0] ?? ''); }); }, [machine]);
  useEffect(() => { setT(null); setPick(null); if (product) get<NonNullable<typeof t>>(`/api/ml/soft/tests?machineId=${machine}&product=${encodeURIComponent(product)}`).then(setT).catch((e) => setErr(e.message)); }, [machine, product]);
  const save = async () => {
    if (!pick) return;
    setBusy(true); setErr(null);
    try { await post('/api/ml/soft/train', { machineId: machine, product, source: pick.source, key: pick.key }); onDone(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return <div className="card"><h2>Make a soft sensor</h2>
    <p className="muted small">Pick a product and a lab test that has results for its batches (read from {t?.links.lims ? 'LIMS' : ''}{t?.links.lims && t?.links.truebatch ? ' and ' : ''}{t?.links.truebatch ? 'TrueBatch' : ''}
      {!t?.links.lims && !t?.links.truebatch ? 'LIMS / TrueBatch when linked' : ''}). Needs {t?.minPairs ?? 15} or more batches with a result. Tags used: {t?.names.join(', ') || '-'}.</p>
    <div className="pill-row">{products.map((p) => <button key={p} className={p === product ? 'on' : ''} onClick={() => setProduct(p)}>{p}</button>)}</div>
    {t && !t.tests.length && <p className="muted small">No lab results found for the {t.batches} finished batches of {product}.</p>}
    <div className="tagpick" style={{ maxHeight: 200 }}>{(t?.tests ?? []).map((x) => <label key={x.source + x.key} className="check">
      <input type="radio" name="softtest" checked={pick === x} disabled={x.pairs < (t?.minPairs ?? 15)} onChange={() => setPick(x)} />
      {x.name}{x.unit ? ` (${x.unit})` : ''} <span className="muted small">{sourceText(x.source)} · {x.pairs} batches{x.limitText ? ` · spec ${x.limitText}` : ''}</span></label>)}</div>
    {err && <p className="error small">{err}</p>}
    <div><button className="primary" disabled={!pick || busy} onClick={save}>{busy ? 'Training and validating ...' : 'Train and validate'}</button></div>
  </div>;
}

/** The tags that contributed most to an anomaly finding, as small bars (from the finding itself, no click needed). */
export function TopTags({ detail }: { detail: Record<string, unknown> }) {
  const top = (detail?.top as { tag: string; c: number }[] | undefined) ?? [];
  if (!top.length) return null;
  const max = Math.max(...top.map((x) => x.c), 1e-9);
  return <div className="toptags">{top.map((x) => <div key={x.tag} className="small"><span>{tagLabel(x.tag)}</span><span className="bar-h"><i style={{ width: `${(x.c / max) * 100}%` }} /></span></div>)}</div>;
}
