import { useEffect, useMemo, useState } from 'react';
import { get } from '../api.js';
import { dur, when, tagLabel } from '../fmt.js';
import { Chart, COLORS, type ChartSeries } from '../components/Chart.js';
import type { Me } from '../App.js';
import { SoftPanel } from '../components/Soft.js';
import { editionName } from '../../../shared/editions.js';

interface BatchCtx { batch: Batch & { productName: string | null }; steps: { step: string; stepName: string; start: string; end: string | null }[]; links: string[];
  materials?: { lot_number: string; material_code: string; quantity: number | null; unit: string | null; step_name: string | null; step: string | null }[] | null;
  release?: { known: boolean; edition?: string | null; released: boolean; status: string | null; coa: string | null; eligible: boolean } | null;
  running?: { stage_title: string | null; step_title: string | null; expected_finish_at: string | null; expected_yield_percent: number | null } | null;
  alarms: { n: number; action: number } }

/** C1: one batch with what the linked products say about it (steps, lots, release, CoA, running step). */
function BatchContext({ id, onClose }: { id: number; onClose: () => void }) {
  const [c, setC] = useState<BatchCtx | null>(null);
  useEffect(() => { setC(null); get<BatchCtx>(`/api/batches/${id}/context`).then(setC).catch(() => {}); }, [id]);
  if (!c) return <div className="card"><p className="muted">Loading ...</p></div>;
  const b = c.batch;
  return <div className="card">
    <div className="card-head"><h2>Batch {b.batchNo}</h2><button onClick={onClose}>Close</button></div>
    <p className="small">{b.productName ? `${b.productName} (${b.product})` : b.product || 'no product'} · {when(b.start)} – {b.end ? when(b.end) : 'running'} ·
      {b.source === 'truebatch' ? <> from <b>{editionName(b.edition)}</b> (machine use)</> : " from the machine's batch-id tag"} · {c.alarms.n} alarm(s){c.alarms.action ? `, ${c.alarms.action} action` : ''}</p>
    {c.release && <p className="small">{c.release.known ? <>{editionName(c.release.edition ?? b.edition)}: <b>{c.release.status ?? '-'}</b>{(c.release.status ?? '').trim().toLowerCase() === (c.release.released ? 'released' : 'not released') ? '' : c.release.released ? ' (released)' : ' (not released)'}</> : 'Not in TrueBatch.'}
      {c.release.coa != null && <> · release CoA: <b>{c.release.coa}</b></>}</p>}
    {c.running && <p className="small">Now (Operations): {c.running.stage_title} › {c.running.step_title}{c.running.expected_finish_at ? `, expected finish ${when(c.running.expected_finish_at)}` : ''}
      {c.running.expected_yield_percent != null ? `, expected yield ${c.running.expected_yield_percent} %` : ''}</p>}
    {c.steps.length > 0 && <><b className="small">Steps on this machine</b><ul className="small">{c.steps.map((s) => <li key={s.step + s.start}>{s.stepName || s.step}: {when(s.start)} – {s.end ? when(s.end) : 'running'}</li>)}</ul></>}
    {c.materials && c.materials.length > 0 && <><b className="small">Material lots ({editionName(b.edition)})</b><ul className="small">{c.materials.slice(0, 30).map((m, i) => <li key={i}>{m.material_code} lot <b>{m.lot_number}</b>
      {m.quantity != null ? ` · ${m.quantity} ${m.unit ?? ''}` : ''}{m.step_name || m.step ? ` · ${m.step_name || m.step}` : ''}</li>)}</ul></>}
    {!c.links.length && <p className="muted small">TrueBatch, Operations and LIMS are not linked: only the historian's own data is shown.</p>}
    <SoftPanel batchId={id} />
  </div>;
}

interface Batch { id: number; machineId: number; batchNo: string; product: string; productName?: string | null; productMissing?: boolean; start: string; end: string | null; durationS: number; source: string; edition?: string | null }
interface Model { id: number; machineId: number; kind: string; version: number; params: { product?: string; names?: string[] }; approvedBy: string | null }
interface GoldenScore { batch: { batch_no: string; product: string }; names: string[]; problems?: string[];
  score: { deviates: boolean; distance: number; progress: number; reason: string; tags: { tag: string; out_frac: number; worst_sd: number; direction: string | null; first_out_min: number | null }[];
    bands: { t_min: number[]; batch: number[][]; median: number[][]; lo: number[][]; hi: number[][] } } | null }

/** Product in words: its master-data name with the machine's code, "code (no master product)" when master data does not
 * know the code, or the code alone (master data not readable); "no product" when the machine sent none. */
const productText = (b: { product: string; productName?: string | null; productMissing?: boolean }) =>
  (!b.product ? 'no product' : b.productName ? `${b.productName} (${b.product})` : b.productMissing ? `${b.product} (no master product)` : b.product);

export function Batches({ params }: { params: URLSearchParams; me: Me }) {
  const [machines, setMachines] = useState<{ id: number; code: string; type: string | null }[]>([]);
  const [machine, setMachine] = useState<number | null>(Number(params.get('machine')) || null);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [tags, setTags] = useState<{ id: number; name: string; unit: string; machineId: number; dataType: string }[]>([]);
  const [tag, setTag] = useState<number | null>(null);
  const [sel, setSel] = useState<number[]>([]);
  const [overlay, setOverlay] = useState<{ batches: { batch: Batch; t: number[]; v: (number | null)[] }[] } | null>(null);
  const [models, setModels] = useState<Model[]>([]);
  const [gold, setGold] = useState<GoldenScore | null>(null);
  const [goldErr, setGoldErr] = useState<string | null>(null);
  const [shown, setShown] = useState(25);
  const [detail, setDetail] = useState<number | null>(null);
  useEffect(() => { get<{ id: number; code: string; type: string | null }[]>('/api/machines').then((ms) => {
    setMachines(ms); if (!machine) setMachine(ms.find((m) => /press/i.test(m.type ?? ''))?.id ?? ms[0]?.id ?? null); }); }, []);
  useEffect(() => {
    if (!machine) return;
    setShown(25);
    get<Batch[]>(`/api/batches?machineId=${machine}&limit=500`).then((b) => { setBatches(b); setSel(b.filter((x) => x.end).slice(0, 4).map((x) => x.id)); });
    get<typeof tags>(`/api/tags?machineId=${machine}`).then((t) => { const n = t.filter((x) => x.dataType === 'number'); setTags(n); setTag(n.find((x) => x.name.endsWith('MainForce'))?.id ?? n[0]?.id ?? null); });
    get<Model[]>(`/api/models?machineId=${machine}`).then((ms) => setModels(ms.filter((m) => m.kind === 'golden')));
  }, [machine]);
  useEffect(() => {
    if (!tag || !sel.length) { setOverlay(null); return; }
    get<{ batches: { batch: Batch; t: number[]; v: (number | null)[] }[] }>(`/api/batch-overlay?tag=${tag}&batches=${sel.join(',')}`).then(setOverlay);
  }, [tag, sel]);
  const series: ChartSeries[] = useMemo(() => (overlay?.batches ?? []).map((b, i) => ({ label: `${b.batch.batchNo} ${b.batch.product}`, t: b.t, v: b.v, color: COLORS[i % COLORS.length]!, unit: tags.find((t) => t.id === tag)?.unit })), [overlay]);
  const compare = async (b: Batch) => {
    const m = models.filter((x) => x.params.product === b.product).sort((a, c) => c.version - a.version)[0];
    setGold(null); setGoldErr(null);
    if (!b.product) { setGoldErr(`Batch ${b.batchNo} has no product (the machine sent none at its start), so it cannot be compared with a golden batch.`); return; }
    if (!m) { setGoldErr(`No golden batch for ${productText(b)} yet. Make one in ML insights.`); return; }
    try { setGold(await get<GoldenScore>(`/api/ml/golden/${m.id}/batch/${b.id}`)); } catch (e) { setGoldErr((e as Error).message); }
  };
  const unit = tags.find((t) => t.id === tag)?.unit;
  return (
    <>
      <h1>Batches</h1>
      <div className="row"><select value={machine ?? ''} onChange={(e) => setMachine(Number(e.target.value))}>{machines.map((m) => <option key={m.id} value={m.id}>{m.code}</option>)}</select>
        <span className="muted small" style={{ alignSelf: 'center' }}>Batches come from TrueBatch when it is linked (Tablets, Capsules, Injectables: which batch used this machine, at which step), and from the machine's batch-id tag.</span></div>
      <div className="split wide-right">
        <div>
          {detail && <BatchContext id={detail} onClose={() => setDetail(null)} />}
          <div className="card">
            <div className="row" style={{ margin: 0 }}><h2 style={{ flex: 1 }}>Overlay</h2>
              <select value={tag ?? ''} onChange={(e) => setTag(Number(e.target.value))}>{tags.map((t) => <option key={t.id} value={t.id}>{tagLabel(t.name)}</option>)}</select></div>
            {series.length ? <Chart series={series} xIsTime={false} height={340} /> : <p className="muted">Tick batches in the list to overlay them.</p>}
            <p className="muted small">Time from batch start (hours), 1-minute means{unit ? `, ${unit}` : ''}.</p>
          </div>
          {(gold || goldErr) && <div className="card">
            <h2>Golden batch comparison {gold && <>- {gold.batch.batch_no}</>}</h2>
            {goldErr && <p className="notice">{goldErr}</p>}
            {gold?.problems && <p className="notice">{gold.problems.join(' ')}</p>}
            {gold?.score && <>
              <p><span className={`chip ${gold.score.deviates ? 'chip-warn' : 'chip-ok'}`}>{gold.score.deviates ? 'off the golden profile' : 'inside the golden bands'}</span> {gold.score.reason}</p>
              <div className="grid2">{gold.names.map((n, j) => (
                <div key={n}><b className="small">{n}</b><Chart height={180} xIsTime={false} series={[
                  { label: 'this batch', t: gold.score!.bands.t_min.map((x) => x * 60), v: gold.score!.bands.batch.map((r) => r[j] ?? null), color: '#e8500f' },
                  { label: 'golden median', t: gold.score!.bands.t_min.map((x) => x * 60), v: gold.score!.bands.median.map((r) => r[j] ?? null),
                    lo: gold.score!.bands.lo.map((r) => r[j] ?? null), hi: gold.score!.bands.hi.map((r) => r[j] ?? null), color: '#17803d', dash: true }]} />
                  <span className="muted small">{(() => { const t = gold.score!.tags.find((x) => x.tag === n); return t ? `${(t.out_frac * 100).toFixed(0)} % outside the band, worst ${t.worst_sd} sd` : ''; })()}</span></div>))}</div>
              <p className="muted small">Batches are aligned to the golden reference with dynamic time warping (a slower or faster batch is compared at the same stage). Band = median ± {''}k robust sd of the golden batches.</p>
            </>}
          </div>}
        </div>
        <div className="card">
          <h2>Batches</h2>
          <div className="table-wrap"><table className="register"><thead><tr><th></th><th>Batch</th><th>Start</th><th>Length</th><th></th></tr></thead><tbody>
            {batches.slice(0, shown).map((b) => <tr key={b.id}>
              <td><input type="checkbox" checked={sel.includes(b.id)} onChange={() => setSel((s) => (s.includes(b.id) ? s.filter((x) => x !== b.id) : [...s, b.id].slice(-12)))} /></td>
              <td><b className="bn">{b.batchNo}</b><div className="muted small">{productText(b)}{!b.end ? ' · running' : ''}{b.source === 'truebatch' ? ` · ${editionName(b.edition)}` : ''}</div></td><td className="nowrap small">{when(b.start)}</td><td className="small nowrap">{dur(b.durationS)}</td>
              <td className="actions-cell compact"><button onClick={() => setDetail(b.id)}>Details</button><button onClick={() => compare(b)}>Golden</button><a className="button" href={`#/reports?batch=${b.id}`}>Report</a></td></tr>)}
          </tbody></table></div>
          {batches.length > shown && <div className="row inline-row"><button onClick={() => setShown(shown + 25)}>Show {Math.min(25, batches.length - shown)} more</button>
            <span className="muted small">{shown} of {batches.length} batches</span></div>}
        </div>
      </div>
    </>
  );
}
