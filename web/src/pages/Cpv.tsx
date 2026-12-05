import { useEffect, useState } from 'react';
import { get } from '../api.js';
import { num, rangeText, when, tagLabel, short } from '../fmt.js';
import { Chart, type ChartLine } from '../components/Chart.js';
import { SignDialog } from '../components/Sign.js';
import { can, type Me } from '../App.js';
import { serverNow, serverNowMs } from '../clock.js';

// A4: continued process verification of IN-PROCESS parameters (CPP tags): each batch's statistics against the validated
// range read from TrueBatch (batch record limits) or LIMS (spec), else the signed historian limits. Batch-level CPV of
// results (yield, CQAs) stays in Operations; QMS PQR reads both.

interface Overview { rows: { product: string; productName: string | null; tagId: number; tag: string; unit: string; batches: number; outOfRange: number; noRange: number; last: string }[];
  cpps: { id: number; name: string; unit: string; specKey: string | null }[];
  reports: { id: number; product: string; productName: string; from: string; to: string; conclusion: string; approvedBy: string; approvedAt: string }[] }
interface Trend { tag: string; unit: string; specKey: string | null; rows: { batchNo: string; start: string; end: string; n: number; avg: number; min: number; max: number; sd: number | null;
  validLo: number | null; validHi: number | null; validSource: string; validRef: string; outsideS: number; inRange: boolean | null }[];
  valid: { lo: number | null; hi: number | null; source: string; ref: string };
  chart: { n: number; mean: number | null; ucl: number | null; lcl: number | null; ppk: number | null; cpk: number | null; capabilityNote: string | null; note: string | null }; signals: string[] }
interface Summary { parameters: { tagId: number; tag: string; unit: string; batches: number; mean: number | null; ppk: number | null; valid: { lo: number | null; hi: number | null; source: string };
  outOfRange: string[]; signals: string[] }[] }

const SOURCE: Record<string, string> = { truebatch: 'TrueBatch batch record', lims: 'LIMS specification', historian: 'signed historian limits', none: 'no validated range' };
const iso = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);

export function Cpv({ me }: { me: Me }) {
  const [o, setO] = useState<Overview | null>(null);
  const [pick, setPick] = useState<{ product: string; tagId: number } | null>(null);
  const [tr, setTr] = useState<Trend | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [rp, setRp] = useState<{ product: string; from: string; to: string }>({ product: '', from: iso(new Date(serverNowMs() - 90 * 86400_000)), to: iso(serverNow()) });
  const [sum, setSum] = useState<Summary | null>(null);
  const [conclusion, setConclusion] = useState('');
  const [sign, setSign] = useState(false);
  const [rowsShown, setRowsShown] = useState(15);
  useEffect(() => { get<Overview>('/api/cpv/overview').then((x) => { setO(x); const f = x.rows[0]; if (f) { setPick({ product: f.product, tagId: f.tagId }); setRp((r) => ({ ...r, product: f.product })); } })
    .catch((e) => setErr(e.message)); }, []);
  useEffect(() => { if (pick) get<Trend>(`/api/cpv/trend?product=${encodeURIComponent(pick.product)}&tagId=${pick.tagId}`).then(setTr).catch((e) => setErr(e.message)); }, [pick]);
  useEffect(() => { setSum(null); if (rp.product) get<Summary>(`/api/cpv/summary?product=${encodeURIComponent(rp.product)}&from=${rp.from}&to=${rp.to}`).then(setSum).catch(() => setSum(null)); }, [rp]);
  if (err) return <p className="error">{err}</p>;
  if (!o) return <p className="muted">Loading ...</p>;
  const products = [...new Set(o.rows.map((r) => r.product))];
  const pname = (p: string) => { const n = o.rows.find((r) => r.product === p)?.productName; return n ? `${n} (${p})` : p; };
  const lines: ChartLine[] = [];
  if (tr) {
    if (tr.valid.lo != null) lines.push({ value: tr.valid.lo, color: '#c0352b', label: `validated low ${num(tr.valid.lo)}` });
    if (tr.valid.hi != null) lines.push({ value: tr.valid.hi, color: '#c0352b', label: `validated high ${num(tr.valid.hi)}` });
    if (tr.chart.ucl != null) lines.push({ value: tr.chart.ucl, color: '#64748b', label: `UCL ${num(tr.chart.ucl)}` });
    if (tr.chart.lcl != null) lines.push({ value: tr.chart.lcl, color: '#64748b', label: `LCL ${num(tr.chart.lcl)}` });
  }
  return <>
    <h1>Continued process verification</h1>
    <p className="muted small">In-process critical process parameters (tags marked CPP in Set-up) per batch, against the validated range read from TrueBatch or LIMS
      (else the signed historian limits). A batch is in range when its mean is inside and less than 1 % of the batch was outside. Batch results (yield, CQAs) are in Operations' CPV.</p>
    {!o.rows.length && <div className="card"><p>No CPV data yet. {o.cpps.length ? `CPP tags: ${o.cpps.map((c) => c.name).join(', ')}; rows come when their batches finish.` : 'Mark the critical process parameters as CPP in Set-up (with the spec key of the batch record or LIMS test).'}</p></div>}
    <div className="split wide-right">
      <div className="card">
        <h2>Parameters</h2>
        <div className="table-wrap"><table className="register"><thead><tr><th>Product</th><th>Parameter</th><th>Batches</th><th>Out of range</th><th>Last batch</th></tr></thead><tbody>
          {o.rows.map((r) => <tr key={`${r.product}-${r.tagId}`} className={pick?.product === r.product && pick.tagId === r.tagId ? 'sel' : ''} style={{ cursor: 'pointer' }}
            onClick={() => setPick({ product: r.product, tagId: r.tagId })}>
            <td className="small">{r.productName ? `${r.productName} (${r.product})` : r.product}</td><td><b>{short(r.tag)}</b> <span className="muted small">{r.unit}</span></td>
            <td>{r.batches}</td><td>{r.outOfRange ? <span className="chip chip-bad">{r.outOfRange}</span> : <span className="chip chip-ok">0</span>}{r.noRange ? <div className="muted small">{r.noRange} without range</div> : null}</td>
            <td className="small nowrap">{when(r.last)}</td></tr>)}
        </tbody></table></div>
        <p className="muted small">CPP tags: {o.cpps.map((c) => `${tagLabel(c.name)}${c.specKey ? ` (spec key ${c.specKey})` : ' (no spec key)'}`).join(', ') || 'none'}.</p>
      </div>
      <div className="card">
        {tr ? <>
          <h2>{tagLabel(tr.tag)} · {pick && pname(pick.product)}</h2>
          <Chart height={300} lines={lines} series={[{ label: 'batch mean', t: tr.rows.map((r) => new Date(r.end).getTime() / 1000), v: tr.rows.map((r) => r.avg), color: '#e8500f', unit: tr.unit,
            lo: tr.rows.map((r) => r.min), hi: tr.rows.map((r) => r.max) }]} />
          <p className="small">Validated range: <b>{rangeText(tr.valid.lo, tr.valid.hi, tr.unit)}</b> from the {SOURCE[tr.valid.source]}{tr.valid.ref ? ` (${tr.valid.ref})` : ''}.
            {' '}I-MR over batch means: mean {num(tr.chart.mean)}, UCL {num(tr.chart.ucl)}, LCL {num(tr.chart.lcl)}; Ppk {tr.chart.ppk ?? '-'}{tr.chart.capabilityNote ? ` (${tr.chart.capabilityNote})` : ''}.</p>
          {tr.signals.length ? <div className="notice small">{tr.signals.map((s) => <div key={s}>{s}</div>)}</div> : <p className="chip chip-ok">No CPV signal.</p>}
          <div className="table-wrap"><table className="register"><thead><tr><th>Batch</th><th>End</th><th>Mean</th><th>Min – max</th><th>Outside</th><th></th></tr></thead><tbody>
            {[...tr.rows].reverse().slice(0, rowsShown).map((r) => <tr key={r.batchNo}><td><b>{r.batchNo}</b></td><td className="small nowrap">{when(r.end)}</td><td>{num(r.avg)}</td>
              <td className="small">{num(r.min)} – {num(r.max)}</td><td className="small">{r.outsideS ? `${Math.round(r.outsideS / 60)} min` : '-'}</td>
              <td>{r.inRange == null ? <span className="muted small">no range</span> : r.inRange ? <span className="chip chip-ok">in range</span> : <span className="chip chip-bad">out</span>}</td></tr>)}
          </tbody></table></div>
          {tr.rows.length > rowsShown && <button onClick={() => setRowsShown(rowsShown + 20)}>Show more ({tr.rows.length - rowsShown} older)</button>}
        </> : <p className="muted">Pick a parameter.</p>}
      </div>
    </div>
    <div className="card">
      <h2>CPV report</h2>
      <div className="row">
        <select value={rp.product} onChange={(e) => setRp({ ...rp, product: e.target.value })}>{products.map((p) => <option key={p} value={p}>{pname(p)}</option>)}</select>
        <label className="inline">From <input type="date" value={rp.from} onChange={(e) => setRp({ ...rp, from: e.target.value })} /></label>
        <label className="inline">To <input type="date" value={rp.to} onChange={(e) => setRp({ ...rp, to: e.target.value })} /></label>
      </div>
      {sum && <div className="table-wrap"><table className="register"><thead><tr><th>Parameter</th><th>Batches</th><th>Mean</th><th>Ppk</th><th>Validated range</th><th>Signals</th></tr></thead><tbody>
        {sum.parameters.map((p) => <tr key={p.tagId}><td><b>{tagLabel(p.tag)}</b></td><td>{p.batches}</td><td>{num(p.mean, p.unit)}</td><td>{p.ppk ?? '-'}</td>
          <td className="small">{rangeText(p.valid.lo, p.valid.hi, p.unit)} ({SOURCE[p.valid.source]})</td><td className="small">{p.signals.join(' ') || 'none'}</td></tr>)}
        {!sum.parameters.length && <tr><td colSpan={6} className="muted">No CPP batches of this product in the period.</td></tr>}</tbody></table></div>}
      {can(me, 'historian.cpv.approve') && sum && sum.parameters.length > 0 && <>
        <label>Conclusion<textarea value={conclusion} onChange={(e) => setConclusion(e.target.value)} placeholder="E.g. process in a state of control; signals investigated under DEV-..." /></label>
        <div><button className="primary" disabled={conclusion.trim().length < 3} onClick={() => setSign(true)}>Approve the report (sign)</button></div></>}
      <h2 style={{ marginTop: 18 }}>Approved reports</h2>
      {!o.reports.length && <p className="muted small">None yet.</p>}
      {o.reports.map((r) => <div key={r.id} className="small"><b>{r.productName ? `${r.productName} (${r.product})` : r.product}</b> · {r.from.slice(0, 10)} to {r.to.slice(0, 10)} ·
        approved by {r.approvedBy}, {when(r.approvedAt)}<div className="muted">{r.conclusion}</div></div>)}
    </div>
    {sign && <SignDialog action="cpv.approve" payload={{ ...rp, conclusion }} title={`Approve the CPV report of ${pname(rp.product)}, ${rp.from} to ${rp.to}: "${conclusion}"`} onClose={() => setSign(false)} />}
  </>;
}
