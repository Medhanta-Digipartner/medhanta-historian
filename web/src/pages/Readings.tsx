import { useEffect, useMemo, useState } from 'react';
import { get } from '../api.js';
import { limitState, num, onOff, stateWord, when, whenSec } from '../fmt.js';
import { serverNow, serverNowMs } from '../clock.js';

// Readings table (logsheet): rows = times (newest first), columns = tags. Interval raw = every stored value;
// 1 min / 15 min / 1 h = the average over the interval (from the summaries; min-max on hover) or the spot reading at
// the end of the interval. Values outside the current limits are coloured; bad / uncertain / held values are marked.

interface Tag { id: number; name: string; unit: string; kind: string; dataType?: string; role?: string }
interface Lim { tagId: number; alertLo: number | null; alertHi: number | null; actionLo: number | null; actionHi: number | null; version: number; signed: boolean }
interface Cell { v: number | null; q: number | null; min?: number | null; max?: number | null; held?: boolean; n?: number }
interface Res { tags: Tag[]; limits: Lim[]; rows: { t: string; cells: Record<string, Cell> }[]; total: number; interval: string; mode: string }

const PERIODS: [string, number][] = [['1 h', 3600], ['8 h', 8 * 3600], ['24 h', 86400], ['7 days', 7 * 86400], ['30 days', 30 * 86400]];
const INTERVALS: [string, string][] = [['raw', 'Every value'], ['1m', '1 min'], ['15m', '15 min'], ['1h', '1 hour']];
const local = (d: Date) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 16);   // datetime-local in plant time (IST)
const fromLocal = (s: string) => new Date(new Date(`${s}:00Z`).getTime() - 5.5 * 3600_000);
const short = (n: string) => n.slice(n.indexOf('.') + 1);

export function Readings({ params }: { params: URLSearchParams }) {
  const [machines, setMachines] = useState<{ id: number; code: string; name: string }[]>([]);
  const [machine, setMachine] = useState<number | null>(Number(params.get('machine')) || null);
  const [period, setPeriod] = useState<number | null>(8 * 3600);             // null = custom from/to
  const [from, setFrom] = useState(local(new Date(serverNowMs() - 86400_000)));
  const [to, setTo] = useState(local(serverNow()));
  const [interval, setIntervalKind] = useState('15m');
  const [mode, setMode] = useState<'avg' | 'spot'>('avg');
  const [size, setSize] = useState(100);
  const [page, setPage] = useState(0);
  const [res, setRes] = useState<Res | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { get<typeof machines>('/api/machines').then((m) => { setMachines(m); if (!machine && m[0]) setMachine(m[0].id); }); }, []);
  const live = period != null;
  useEffect(() => {
    if (!machine) return;
    const load = () => {
      const [f, t] = live ? [new Date(serverNowMs() - period! * 1000), serverNow()] : [fromLocal(from), fromLocal(to)];
      get<Res>(`/api/readings?machineId=${machine}&from=${f.toISOString()}&to=${t.toISOString()}&interval=${interval}&mode=${mode}&page=${page}&size=${size}`)
        .then((r) => { setRes(r); setErr(null); }).catch((e) => setErr(e.message));
    };
    load();
    if (!live) return;
    const every = { raw: 15_000, '1m': 30_000, '15m': 60_000, '1h': 120_000 }[interval] ?? 60_000;   // auto-refresh while the period ends now
    const t = setInterval(load, every);
    return () => clearInterval(t);
  }, [machine, period, from, to, interval, mode, page, size]);
  useEffect(() => setPage(0), [machine, period, from, to, interval, mode, size]);
  const lim = useMemo(() => new Map((res?.limits ?? []).map((l) => [l.tagId, l])), [res]);
  const pages = res ? Math.max(1, Math.ceil(res.total / size)) : 1;
  const mcode = machines.find((m) => m.id === machine)?.code ?? '';
  const what = interval === 'raw' ? 'every stored value (others held at their last value, in grey)'
    : mode === 'avg' ? `average over each ${INTERVALS.find((i) => i[0] === interval)![1]} (hover: min - max)` : `reading at the end of each ${INTERVALS.find((i) => i[0] === interval)![1]}`;
  const csv = () => {
    if (!res) return;
    const head = ['time (plant)', ...res.tags.map((t) => `${t.name}${t.unit ? ` [${t.unit}]` : ''}`)];
    const lines = [head, ...res.rows.map((r) => [when(r.t), ...res.tags.map((t) => {
      const c = r.cells[t.id];
      return c?.v == null ? '' : `${t.role === 'state' ? stateWord(c.v) : +c.v.toPrecision(6)}${c.q === 2 ? ' BAD' : c.q === 1 ? ' UNCERTAIN' : ''}${c.held ? ' (held)' : ''}`;
    })])].map((l) => l.map((x) => `"${String(x).replaceAll('"', '""')}"`).join(','));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
    a.download = `readings-${mcode}-${interval}-${serverNow().toISOString().slice(0, 16)}.csv`;
    a.click();
  };
  return (
    <>
      <div className="row noprint" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <h1 style={{ margin: 0 }}>Readings</h1>
        <div className="pill-row"><button onClick={csv} disabled={!res?.rows.length}>CSV (this page)</button><button className="primary" onClick={() => window.print()}>Print / PDF</button></div>
      </div>
      <div className="card noprint">
        <div className="row" style={{ margin: 0, alignItems: 'flex-end' }}>
          <label>Machine<select value={machine ?? ''} onChange={(e) => setMachine(Number(e.target.value))}>{machines.map((m) => <option key={m.id} value={m.id}>{m.code} {m.name}</option>)}</select></label>
          <div><div className="muted small">Period</div><div className="pill-row">{PERIODS.map(([l, s]) => <button key={l} className={period === s ? 'on' : ''} onClick={() => setPeriod(s)}>Last {l}</button>)}
            <button className={period == null ? 'on' : ''} onClick={() => setPeriod(null)}>From - to</button></div></div>
          {period == null && <><label>From<input type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
            <label>To<input type="datetime-local" value={to} onChange={(e) => setTo(e.target.value)} /></label></>}
        </div>
        <div className="row" style={{ margin: 0, alignItems: 'flex-end' }}>
          <div><div className="muted small">Interval</div><div className="pill-row">{INTERVALS.map(([k, l]) => <button key={k} className={interval === k ? 'on' : ''} onClick={() => setIntervalKind(k)}>{l}</button>)}</div></div>
          {interval !== 'raw' && <div><div className="muted small">Value</div><div className="pill-row">
            <button className={mode === 'avg' ? 'on' : ''} onClick={() => setMode('avg')}>Average</button>
            <button className={mode === 'spot' ? 'on' : ''} onClick={() => setMode('spot')}>Reading at the time</button></div></div>}
          <label>Rows per page<select value={size} onChange={(e) => setSize(Number(e.target.value))}>{[50, 100, 250, 500].map((n) => <option key={n}>{n}</option>)}</select></label>
        </div>
      </div>
      {err && <p className="error">{err}</p>}
      {res && <>
        <p className="small" style={{ margin: '6px 0 10px' }}><b>{mcode}</b> · {what} · plant time, newest first · coloured against the current limits
          {live ? ' · refreshes by itself' : ''} · <span className="v-alert">■</span> past alert <span className="v-action">■</span> past action · <span className="flag-q">?</span> {interval !== 'raw' && mode === 'avg' ? 'some values in the interval were bad or uncertain' : 'uncertain'} · <span className="flag-q bad">✕</span> bad or no data</p>
        <div className="table-wrap readings"><table className="register"><thead><tr><th>Time</th>{res.tags.map((t) => {
          const l = lim.get(t.id);
          return <th key={t.id} title={l ? `limits v${l.version}${l.signed ? ', signed' : ', not signed'}: alert ${l.alertLo ?? ''}..${l.alertHi ?? ''}, action ${l.actionLo ?? ''}..${l.actionHi ?? ''}` : 'no limits'}>
            {short(t.name)}{t.kind === 'calc' ? '*' : ''}<div className="unit">{t.unit || ' '}</div></th>;
        })}</tr></thead><tbody>
          {res.rows.map((r) => <tr key={r.t}><td className="nowrap"><b>{interval === 'raw' ? whenSec(r.t) : when(r.t)}</b></td>
            {res.tags.map((t) => {
              const c = r.cells[t.id];
              if (!c || (c.v == null && c.q !== 2)) return <td key={t.id} className="num muted">-</td>;
              const st = c.v == null ? 'bad' : limitState(c.v, lim.get(t.id) ?? {});
              const isState = t.role === 'state';
              const range = c.min == null ? '' : isState ? (c.min === c.max ? stateWord(c.min) : `${stateWord(c.min)} to ${stateWord(c.max)}`) : `min ${num(c.min)} - max ${num(c.max)}`;
              return <td key={t.id} className={`num st-${st}${c.held ? ' held' : ''}`} title={c.min != null ? `${range} (${c.n} values)` : c.held ? 'held: no new value at this time' : ''}>
                {c.v == null ? <span className="flag-q bad">✕</span> : t.dataType === 'bool' ? (interval === 'raw' || mode === 'spot' ? onOff(c.v, t.role) : `${Math.round(c.v * 100)} % ${t.role === 'run' ? 'running' : 'on'}`)
                  : isState ? (c.min != null && c.min !== c.max ? 'mixed' : stateWord(c.v)) : num(c.v)}{c.q === 1 && <span className="flag-q">?</span>}{c.q === 2 && c.v != null && <span className="flag-q bad">✕</span>}</td>;
            })}</tr>)}
          {!res.rows.length && <tr><td colSpan={res.tags.length + 1} className="muted">No readings in this period.</td></tr>}
        </tbody></table></div>
        <div className="row noprint" style={{ alignItems: 'center' }}>
          <button disabled={page === 0} onClick={() => setPage(0)}>Newest</button><button disabled={page === 0} onClick={() => setPage(page - 1)}>Newer</button>
          <span className="small">Page {page + 1} of {pages} ({res.total} rows)</span>
          <button disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>Older</button>
        </div>
        <p className="muted small">* calculated tag. Printed {when(serverNow())}.</p>
      </>}
    </>
  );
}
