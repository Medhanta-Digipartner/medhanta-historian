import { useEffect, useState } from 'react';
import { get } from '../api.js';
import { dur, num, when } from '../fmt.js';

// C6 soft sensors on the machine and batch pages: the predicted lab result of the running (or a finished) batch with
// its 90 % interval, against the spec, and the record of recent batches with the lab result beside it.
// Always labelled "predicted, not a release result".

export interface SoftPrediction { batchId: number; batchNo: string; start: string; end: string | null; at: string; minutes: number; pred: number; lo: number; hi: number;
  status: 'in' | 'near' | 'out' | null; inside: boolean; final: boolean; lab: number | null }
export interface SoftSpec { lo: number | null; hi: number | null; text: string; ref: string }
export interface SoftValidation { n_train?: number; n_test?: number; rmse?: number; bias?: number; r2?: number; skill?: number; rmse_if_average?: number; halfwidth?: number;
  coverage?: number; spec_agree?: number; out_actual?: number; out_caught?: number; false_out?: number; passed?: boolean; rule?: string; components?: number;
  test?: { id: string; y: number; pred: number }[] }
interface SoftModel { id: number; version: number; product: string; source: string; demo: boolean; testName: string; unit: string; spec: SoftSpec | null;
  approvedBy: string; approvedAt: string; validation: SoftValidation; halfwidth: number; predictions: SoftPrediction[] }

export const SOFT_ADVISORY = 'Predicted, not a release result: the QC result decides.';

export function softStatus(p: { status: string | null; inside: boolean }) {
  if (!p.inside) return { cls: '', text: 'outside the training range: not reliable' };
  if (p.status === 'out') return { cls: 'chip-bad', text: 'predicted outside spec' };
  if (p.status === 'near') return { cls: 'chip-warn', text: 'interval reaches a spec limit' };
  if (p.status === 'in') return { cls: 'chip-ok', text: 'predicted in spec' };
  return { cls: 'chip-info', text: 'no spec' };
}
export const sourceText = (s: string, demo?: boolean) => (demo || s === 'demo' ? 'DEMO simulated lab' : s === 'lims' ? 'LIMS results' : 'TrueBatch readings');
const labIn = (v: number, spec: SoftSpec | null) => !spec || ((spec.lo == null || v >= spec.lo) && (spec.hi == null || v <= spec.hi));

export function SoftPanel({ machineId, batchId, product }: { machineId?: number; batchId?: number; product?: string | null }) {
  const [r, setR] = useState<{ models: SoftModel[] } | null>(null);
  useEffect(() => {
    const q = batchId ? `batchId=${batchId}` : `machineId=${machineId}`;
    const load = () => get<{ models: SoftModel[] }>(`/api/soft?${q}`).then(setR).catch(() => {});
    void load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [machineId, batchId]);
  if (!r?.models.length) return null;
  // on the machine page: the running product's soft sensors (all when nothing runs or none fits)
  const mine = product ? r.models.filter((m) => m.product === product) : [];
  const shown = mine.length ? mine : r.models;
  return <div className="card">
    <h2>Predicted lab results <span className="chip chip-info">predicted, not a release result</span></h2>
    {shown.map((m) => <SoftBlock key={m.id} m={m} one={!!batchId} />)}
    {shown.length < r.models.length && <p className="muted small">{r.models.length - shown.length} more for other products: ML insights.</p>}
    <p className="muted small">{SOFT_ADVISORY} Soft sensor = a model approved by QA that predicts the lab result from the batch's process tags (running means so far);
      the interval holds the lab result about 9 times in 10.</p>
  </div>;
}

function SoftBlock({ m, one }: { m: SoftModel; one: boolean }) {
  const cur = m.predictions[0];
  const st = cur ? softStatus(cur) : null;
  return <div style={{ marginBottom: 10 }}>
    <b className="small">{m.testName} · {m.product}</b> {m.demo && <span className="chip chip-warn small">DEMO</span>}
    {cur && <div className="small">
      Batch <b>{cur.batchNo}</b>{cur.end ? '' : ` (running, ${dur(cur.minutes * 60)} of running data)`}: predicted <b>{num(cur.pred, m.unit)}</b>
      <span className="muted"> (90 % interval {num(cur.lo)} – {num(cur.hi)})</span>{m.spec ? <> · spec {m.spec.text}</> : null}{' '}
      <span className={`chip ${st!.cls} small`}>{st!.text}</span>
      {cur.final && <> · lab: {cur.lab != null ? <b>{num(cur.lab, m.unit)}</b> : <span className="muted">pending</span>}</>}
    </div>}
    {!cur && <div className="muted small">No batch predicted yet (approved {when(m.approvedAt)}).</div>}
    {!one && m.predictions.length > 1 && <div className="table-wrap"><table className="register small"><thead><tr><th>Batch</th><th>Predicted (90 %)</th><th>Lab result</th></tr></thead><tbody>
      {m.predictions.slice(1, 7).map((p) => <tr key={p.batchId}><td className="bn">{p.batchNo}</td>
        <td className="nowrap">{num(p.pred)} <span className="muted">({num(p.lo)} – {num(p.hi)})</span>{p.status === 'out' && p.inside ? <span className="chip chip-bad small">out</span> : null}</td>
        <td className="nowrap">{p.lab != null ? <>{num(p.lab)}{!labIn(p.lab, m.spec) ? <span className="chip chip-bad small">OOS</span> : null}
          {p.lab < p.lo || p.lab > p.hi ? <span className="muted"> outside interval</span> : null}</> : <span className="muted">{p.final ? 'pending' : 'running'}</span>}</td></tr>)}
    </tbody></table></div>}
    <div className="muted small">Model v{m.version} from {sourceText(m.source, m.demo)}; held out {m.validation.n_test ?? '-'} batches: error ± {num(m.validation.rmse)} {m.unit} (RMSE),
      R² {num(m.validation.r2)}; approved by {m.approvedBy}.</div>
  </div>;
}

/** Held-out batches: predicted against the lab result (a dot per batch; on the line = exact; band = 90 % interval). */
export function SoftScatter({ v, unit, spec }: { v: SoftValidation; unit: string; spec: SoftSpec | null }) {
  const pts = v.test ?? [];
  if (pts.length < 2) return null;
  const hw = v.halfwidth ?? 0;
  const all = pts.flatMap((p) => [p.y, p.pred]);
  const lo = Math.min(...all) - hw * 0.3, hi = Math.max(...all) + hw * 0.3;
  const W = 260, H = 200, pad = 34;
  const x = (val: number) => pad + ((val - lo) / (hi - lo)) * (W - pad - 8);
  const y = (val: number) => H - pad - ((val - lo) / (hi - lo)) * (H - pad - 8);
  return <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="held-out batches, predicted against lab" style={{ maxWidth: 340, display: 'block' }}>
    <polygon points={`${x(lo)},${y(lo + hw)} ${x(hi - hw)},${y(hi)} ${x(hi)},${y(hi)} ${x(hi)},${y(hi - hw)} ${x(lo + hw)},${y(lo)} ${x(lo)},${y(lo)}`} fill="#1f63b81a" />
    <line x1={x(lo)} y1={y(lo)} x2={x(hi)} y2={y(hi)} stroke="#888" strokeDasharray="3 3" />
    {spec?.lo != null && spec.lo > lo && <line x1={x(spec.lo)} y1={8} x2={x(spec.lo)} y2={H - pad} stroke="#c0352b" strokeDasharray="2 3" />}
    {spec?.hi != null && spec.hi < hi && <line x1={x(spec.hi)} y1={8} x2={x(spec.hi)} y2={H - pad} stroke="#c0352b" strokeDasharray="2 3" />}
    {pts.map((p, i) => <circle key={i} cx={x(p.y)} cy={y(p.pred)} r={3} fill={Math.abs(p.y - p.pred) <= hw ? '#e8500f' : '#c0352b'} />)}
    <line x1={pad} y1={H - pad} x2={W - 8} y2={H - pad} stroke="#bbb" /><line x1={pad} y1={8} x2={pad} y2={H - pad} stroke="#bbb" />
    <text x={W / 2} y={H - 8} fontSize="10" textAnchor="middle">lab result {unit} (red dashes: spec)</text>
    <text x={10} y={H / 2} fontSize="10" textAnchor="middle" transform={`rotate(-90 10 ${H / 2})`}>predicted</text>
    <text x={pad} y={H - pad + 12} fontSize="9">{num(lo)}</text><text x={W - 8} y={H - pad + 12} fontSize="9" textAnchor="end">{num(hi)}</text>
  </svg>;
}
