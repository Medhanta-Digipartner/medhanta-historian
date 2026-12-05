import { useEffect, useMemo, useState } from 'react';
import { get } from '../api.js';
import { count, fmtNum, num, short, when, dur, tagLabel } from '../fmt.js';
import { ruleBreakSummary } from '../../../shared/spc.js';
import { Chart, COLORS, type ChartLine, type ChartSeries } from '../components/Chart.js';
import { serverNowMs } from '../clock.js';

// Upgrade phase 1 read-only views: SPC charts (A3), alarm-management analytics (A5) and arbitrary-interval
// resample/export (A2). All information only; nothing is signed here.

interface Tag { id: number; name: string; unit: string; machineId: number | null; dataType: string }

const RANGES: [string, number][] = [['6h', 6 * 3600], ['24h', 86400], ['7d', 7 * 86400], ['30d', 30 * 86400]];
const iso = (s: number) => new Date(s * 1000).toISOString();

export function Analytics({ params }: { params: URLSearchParams }) {
  const [tab, setTab] = useState<'spc' | 'alarms' | 'export'>((params.get('view') as 'spc') || 'spc');
  return (
    <>
      <h1>Analytics</h1>
      <div className="subtabs">
        <button className={tab === 'spc' ? 'on' : ''} onClick={() => setTab('spc')}>SPC charts</button>
        <button className={tab === 'alarms' ? 'on' : ''} onClick={() => setTab('alarms')}>Alarm performance</button>
        <button className={tab === 'export' ? 'on' : ''} onClick={() => setTab('export')}>Resample / export</button>
      </div>
      {tab === 'spc' && <Spc />}
      {tab === 'alarms' && <AlarmPerf />}
      {tab === 'export' && <Resample />}
    </>
  );
}

// ---------------------------------------------------------------- A3 SPC
interface SpcResp {
  chart: string; tag: Tag; points?: { t: number; v: number }[]; subgroupTimes?: number[]; times?: number[]; values?: number[];
  mean?: number | null; ucl?: number | null; lcl?: number | null; mrBar?: number | null; mrUcl?: number | null; sigmaWithin?: number | null;
  grandMean?: number | null; rBar?: number | null; xUcl?: number | null; xLcl?: number | null; rUcl?: number | null; rLcl?: number | null; means?: number[]; ranges?: number[];
  cpk?: number | null; ppk?: number | null; capabilityNote?: string | null; note?: string | null;
  nelson?: { rule: number; text: string; points: number[] }[];
  cPlus?: number[]; cMinus?: number[]; signal?: number[]; firstOoc?: number | null; firstOocT?: number | null; target?: number; h?: number; k?: number;
}

function Spc() {
  const [tags, setTags] = useState<Tag[]>([]);
  const [tagId, setTagId] = useState<number | null>(null);
  const [chart, setChart] = useState<'imr' | 'xbar' | 'cusum'>('imr');
  const [source, setSource] = useState<'raw' | '1m' | '1h'>('1m');
  const [span, setSpan] = useState(86400);
  const [n, setN] = useState(5);
  const [data, setData] = useState<SpcResp | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { get<Tag[]>('/api/tags').then((ts) => { const nums = ts.filter((t) => t.dataType === 'number'); setTags(nums); if (nums[0]) setTagId((id) => id ?? nums[0]!.id); }); }, []);
  useEffect(() => {
    if (!tagId) return;
    const to = serverNowMs() / 1000, from = to - span;
    get<SpcResp>(`/api/spc?tagId=${tagId}&from=${iso(from)}&to=${iso(to)}&chart=${chart}&source=${source}&n=${n}`)
      .then((d) => { setData(d); setErr(null); }).catch((e) => { setErr(e.message); setData(null); });
  }, [tagId, chart, source, span, n]);

  const { series, lines } = useMemo(() => {
    const series: ChartSeries[] = []; const lines: ChartLine[] = [];
    if (!data) return { series, lines };
    if (data.chart === 'imr' && data.points) {
      series.push({ label: 'value', t: data.points.map((p) => p.t), v: data.points.map((p) => p.v), color: COLORS[0]! });
      for (const [v, c, lab] of [[data.mean, '#475569', 'centre'], [data.ucl, '#c0352b', 'UCL'], [data.lcl, '#c0352b', 'LCL']] as const)
        if (v != null) lines.push({ value: v, color: c, label: `${lab} ${num(v)}` });
    } else if (data.chart === 'xbar' && data.subgroupTimes && data.means) {
      series.push({ label: 'subgroup mean', t: data.subgroupTimes, v: data.means, color: COLORS[0]! });
      for (const [v, c, lab] of [[data.grandMean, '#475569', 'centre'], [data.xUcl, '#c0352b', 'UCL'], [data.xLcl, '#c0352b', 'LCL']] as const)
        if (v != null) lines.push({ value: v, color: c, label: `${lab} ${num(v)}` });
    } else if (data.chart === 'cusum' && data.times) {
      series.push({ label: 'C+', t: data.times, v: data.cPlus ?? [], color: COLORS[0]! });
      series.push({ label: 'C−', t: data.times, v: data.cMinus ?? [], color: COLORS[1]! });
      if (data.h != null) lines.push({ value: data.h, color: '#c0352b', label: `decision h ${num(data.h)}` });
    }
    return { series, lines };
  }, [data]);

  return (
    <div className="split">
      <div className="card">
        {err && <p className="error">{err}</p>}
        {data && <Chart series={series} lines={lines} height={360} yLabel={data.chart === 'cusum' ? 'cumulative sum' : data.tag.unit || data.tag.name} />}
        {data && <SpcStats data={data} />}
      </div>
      <div className="card">
        <h2>SPC</h2>
        <label>Tag<select value={tagId ?? ''} onChange={(e) => setTagId(Number(e.target.value))}>{tags.map((t) => <option key={t.id} value={t.id}>{tagLabel(t.name)}</option>)}</select></label>
        <label>Chart<select value={chart} onChange={(e) => setChart(e.target.value as 'imr')}>
          <option value="imr">Individuals (I-MR)</option><option value="xbar">Xbar-R (subgroups)</option><option value="cusum">CUSUM</option></select></label>
        {chart === 'xbar' && <label>Subgroup size<input type="number" min={2} max={10} value={n} onChange={(e) => setN(Number(e.target.value))} /></label>}
        <label>Points from<select value={source} onChange={(e) => setSource(e.target.value as '1m')}>
          <option value="1m">1-minute means</option><option value="1h">1-hour means</option><option value="raw">raw values</option></select></label>
        <div className="pill-row">{RANGES.map(([k, s]) => <button key={k} className={span === s ? 'on' : ''} onClick={() => setSpan(s)}>{k}</button>)}</div>
        <p className="muted small">Western Electric and Nelson rules flag out-of-trend points; Cpk/Ppk compare the spread with the signed action limits. View only.</p>
      </div>
    </div>
  );
}

function SpcStats({ data }: { data: SpcResp }) {
  return <>
    <table className="register"><tbody>
      {data.chart === 'imr' && <>
        <tr><td>Centre</td><td>{num(data.mean)}</td><td>UCL / LCL</td><td>{num(data.ucl)} / {num(data.lcl)}</td></tr>
        <tr><td>Sigma (within)</td><td>{num(data.sigmaWithin)}</td><td>MR̄ / MR UCL</td><td>{num(data.mrBar)} / {num(data.mrUcl)}</td></tr></>}
      {data.chart === 'xbar' && <>
        <tr><td>Grand mean</td><td>{num(data.grandMean)}</td><td>Xbar UCL / LCL</td><td>{num(data.xUcl)} / {num(data.xLcl)}</td></tr>
        <tr><td>R̄</td><td>{num(data.rBar)}</td><td>R UCL / LCL</td><td>{num(data.rUcl)} / {num(data.rLcl)}</td></tr></>}
      {data.chart === 'cusum' && <tr><td>Target</td><td>{num(data.target)}</td><td>First out of control</td><td>{data.firstOocT ? when(data.firstOocT * 1000) : 'none'}</td></tr>}
      {data.chart !== 'cusum' && <tr><td>Cpk</td><td>{data.cpk != null ? data.cpk.toFixed(2) : '-'}</td><td>Ppk</td><td>{data.ppk != null ? data.ppk.toFixed(2) : '-'}</td></tr>}
    </tbody></table>
    {data.capabilityNote && <p className="muted small">{data.capabilityNote}</p>}
    {data.note && <p className="muted small">{data.note}</p>}
    {!!data.nelson?.length && <p className="small"><b>Rule breaks:</b> {ruleBreakSummary(data.nelson)}</p>}
  </>;
}

// ---------------------------------------------------------------- A5 alarm performance
interface AlarmAnalytics {
  summary: { total: number; perTenMin: number; peakTenMin: number; target: number; floodWindows: number; floodThreshold: number };
  rate: { t: number; count: number }[];
  floods: { window: string; area: string | null; machineId: number; count: number }[];
  badActors: { tagId: number; tag: string; machineId: number | null; area: string | null; count: number; standingS: number; actionN: number }[];
  stale: { id: number; tag: string; level: string; start: string; ageH: number }[];
  chattering: { tag: string; count: number }[];
  staleHours: number; bucket: string;
}

function AlarmPerf() {
  const [machines, setMachines] = useState<{ id: number; code: string }[]>([]);
  const [machineId, setMachineId] = useState<number | null>(null);
  const [span, setSpan] = useState(7 * 86400);
  const [data, setData] = useState<AlarmAnalytics | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { get<{ id: number; code: string }[]>('/api/machines').then(setMachines); }, []);
  useEffect(() => {
    const to = serverNowMs() / 1000, from = to - span;
    get<AlarmAnalytics>(`/api/alarm-analytics?from=${iso(from)}&to=${iso(to)}${machineId ? `&machineId=${machineId}` : ''}`)
      .then((d) => { setData(d); setErr(null); }).catch((e) => setErr(e.message));
  }, [machineId, span]);
  const rateSeries: ChartSeries[] = data ? [{ label: 'alarms / bucket', t: data.rate.map((r) => r.t), v: data.rate.map((r) => r.count), color: COLORS[0]! }] : [];
  return (
    <div className="split">
      <div className="card">
        {err && <p className="error">{err}</p>}
        {data && <>
          <div className="pill-row" style={{ gap: 12, marginBottom: 8 }}>
            <Tile label="Alarms" value={count(data.summary.total)} />
            <Tile label="Per 10 min" value={fmtNum(data.summary.perTenMin, 2)} note={`target < ${data.summary.target}`} />
            <Tile label="Peak / 10 min" value={count(data.summary.peakTenMin)} />
            <Tile label="Flood windows" value={count(data.summary.floodWindows)} note={`> ${data.summary.floodThreshold} / 10 min`} />
          </div>
          <Chart series={rateSeries} height={200} yLabel={`alarms per ${data.bucket === '1d' ? 'day' : data.bucket === '1h' ? 'hour' : '10 min'}`} yFrom0 />
          <h2>Bad actors (top tags)</h2>
          <table className="register"><thead><tr><th>Tag</th><th>Area</th><th>Count</th><th>Standing</th><th>Action</th></tr></thead><tbody>
            {data.badActors.map((b) => <tr key={b.tagId}><td>{tagLabel(b.tag)}</td><td className="muted small">{b.area ?? '-'}</td><td>{count(b.count)}</td><td>{dur(b.standingS)}</td><td>{count(b.actionN ?? 0)}</td></tr>)}
          </tbody></table>
          {!!data.stale.length && <><h2>Stale / standing alarms (open &gt; {data.staleHours} h, unacknowledged)</h2>
            <table className="register"><thead><tr><th>Tag</th><th>Level</th><th>Since</th><th>Age</th></tr></thead><tbody>
              {data.stale.map((s) => <tr key={s.id}><td>{tagLabel(s.tag)}</td><td>{s.level}</td><td className="muted small">{when(s.start)}</td><td>{dur(s.ageH * 3600)}</td></tr>)}
            </tbody></table></>}
          {!!data.floods.length && <p className="small"><b>Floods:</b> {data.floods.slice(0, 5).map((f) => `${f.area ?? 'machine ' + f.machineId}: ${f.count} in a 10-min window`).join('; ')}</p>}
        </>}
      </div>
      <div className="card">
        <h2>Alarm performance</h2>
        <label>Machine<select value={machineId ?? ''} onChange={(e) => setMachineId(e.target.value ? Number(e.target.value) : null)}>
          <option value="">All</option>{machines.map((m) => <option key={m.id} value={m.id}>{m.code}</option>)}</select></label>
        <div className="pill-row">{[['24h', 86400], ['7d', 7 * 86400], ['30d', 30 * 86400]].map(([k, s]) => <button key={k} className={span === s ? 'on' : ''} onClick={() => setSpan(s as number)}>{k}</button>)}</div>
        <p className="muted small">ISA-18.2: aim for fewer than one alarm per operator every 10 minutes; a 10-minute window with more than ten is a flood. "By area" uses the asset tree.</p>
      </div>
    </div>
  );
}

function Tile({ label, value, note }: { label: string; value: string; note?: string }) {
  return <div style={{ textAlign: 'center' }}><div style={{ fontSize: '1.6rem', fontWeight: 600 }}>{value}</div><div className="muted small">{label}</div>{note && <div className="muted small">{note}</div>}</div>;
}

// ---------------------------------------------------------------- A2 resample / export
function Resample() {
  const [tags, setTags] = useState<Tag[]>([]);
  const [sel, setSel] = useState<number[]>([]);
  const [span, setSpan] = useState(86400);
  const [step, setStep] = useState(300);
  const [agg, setAgg] = useState('avg');
  const [source, setSource] = useState('auto');
  const [data, setData] = useState<{ series: { tagId: number; name: string; unit: string; points: { t: number; v: number | null; uncertain?: boolean }[] }[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { get<Tag[]>('/api/tags').then((ts) => setTags(ts.filter((t) => t.dataType === 'number'))); }, []);
  const qs = () => { const to = serverNowMs() / 1000, from = to - span; return `tags=${sel.join(',')}&from=${iso(from)}&to=${iso(to)}&step=${step}&agg=${agg}&source=${source}`; };
  const run = () => { if (!sel.length) return; get<typeof data>(`/api/query?${qs()}`).then((d) => { setData(d); setErr(null); }).catch((e) => { setErr(e.message); setData(null); }); };
  const toggle = (id: number) => setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : s.length >= 12 ? s : [...s, id]));
  const times = data?.series[0]?.points.map((p) => p.t) ?? [];
  return (
    <div className="split">
      <div className="card">
        {err && <p className="error">{err}</p>}
        {data && <table className="register"><thead><tr><th>Time</th>{data.series.map((s) => <th key={s.tagId}>{short(s.name)}</th>)}</tr></thead><tbody>
          {times.slice(0, 200).map((t, i) => <tr key={t}><td className="muted small">{when(t * 1000)}</td>
            {data.series.map((s) => { const p = s.points[i]; return <td key={s.tagId} className={p?.uncertain ? 'muted' : ''}>{p?.v == null ? '-' : num(p.v)}{p?.uncertain ? ' ?' : ''}</td>; })}</tr>)}
        </tbody></table>}
        {data && times.length > 200 && <p className="muted small">Showing the first 200 of {times.length} rows — use Download CSV for all.</p>}
      </div>
      <div className="card">
        <h2>Resample / export</h2>
        <p className="muted small">Any step with an aggregate (min/max/avg/first/last/count), or PI-style interpolated/held values from the good raw samples. Rows start on round interval boundaries in plant time (15 min → :00, :15, :30, :45). An interpolated cell is marked "?" when it is uncertain: across a data gap, or before the first / after the last stored value.</p>
        <label>Step (seconds)<input type="number" min={1} value={step} onChange={(e) => setStep(Number(e.target.value))} /></label>
        <label>Aggregate<select value={agg} onChange={(e) => setAgg(e.target.value)}>{['avg', 'min', 'max', 'first', 'last', 'count', 'interpolated'].map((a) => <option key={a}>{a}</option>)}</select></label>
        <label>Source<select value={source} onChange={(e) => setSource(e.target.value)}>{['auto', 'raw', '1m', '1h'].map((a) => <option key={a}>{a}</option>)}</select></label>
        <div className="pill-row">{RANGES.map(([k, s]) => <button key={k} className={span === s ? 'on' : ''} onClick={() => setSpan(s)}>{k}</button>)}</div>
        <div className="tagpick">{tags.map((t) => <label key={t.id} className="check"><input type="checkbox" checked={sel.includes(t.id)} onChange={() => toggle(t.id)} />{tagLabel(t.name)} <span className="muted small">{t.unit}</span></label>)}</div>
        <div className="pill-row"><button className="primary" onClick={run} disabled={!sel.length}>Run</button>
          <a href={`/api/query?${qs()}&format=csv`} className={!sel.length ? 'disabled' : ''}><button disabled={!sel.length}>Download CSV</button></a></div>
      </div>
    </div>
  );
}
