import { useEffect, useMemo, useState } from 'react';
import { get } from '../api.js';
import { when, num, tagLabel, short } from '../fmt.js';
import { Chart, COLORS, type ChartLine, type ChartRange, type ChartSeries } from '../components/Chart.js';
import { BatchStrip } from '../components/BatchStrip.js';
import { serverNowMs } from '../clock.js';

interface Tag { id: number; name: string; unit: string; machineId: number | null; dataType: string; kind: string; group: string; description: string }
interface Trend { tags: { id: number; name: string; unit: string }[]; limits: { tagId: number; alertLo: number | null; alertHi: number | null; actionLo: number | null; actionHi: number | null }[];
  alarms: { tagId: number; level: string; start: string; end: string | null }[]; series: { tagId: number; source: string; t: number[]; v: (number | null)[]; lo?: (number | null)[]; hi?: (number | null)[] }[] }

/** Plant time as ISO 8601 with its offset: 2026-11-27T18:36:00+05:30. */
const plantIso = (s: number) => `${new Date(s * 1000 + 5.5 * 3600_000).toISOString().slice(0, 19)}+05:30`;

const RANGES: [string, number][] = [['1h', 3600], ['6h', 6 * 3600], ['24h', 86400], ['7d', 7 * 86400], ['30d', 30 * 86400], ['45d', 45 * 86400]];

export function Trends({ params }: { params: URLSearchParams }) {
  const [tags, setTags] = useState<Tag[]>([]);
  const [machines, setMachines] = useState<{ id: number; code: string }[]>([]);
  const [sel, setSel] = useState<number[]>(() => (params.get('tags') ?? '').split(',').filter(Boolean).map(Number));
  const [range, setRange] = useState<[number, number]>(() => {
    const r = RANGES.find(([k]) => k === params.get('range'))?.[1] ?? 6 * 3600;
    const now = serverNowMs() / 1000;
    return [Number(params.get('from')) || now - r, Number(params.get('to')) || now];
  });
  const [live, setLive] = useState(!params.get('from'));
  const [data, setData] = useState<Trend | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  useEffect(() => { get<Tag[]>('/api/tags').then(setTags); get<{ id: number; code: string }[]>('/api/machines').then(setMachines); }, []);
  useEffect(() => {
    if (!sel.length) { setData(null); return; }
    const load = () => {
      const span = range[1] - range[0];
      const [f, t] = live ? [serverNowMs() / 1000 - span, serverNowMs() / 1000] : range;
      get<Trend>(`/api/trend?tags=${sel.join(',')}&from=${new Date(f * 1000).toISOString()}&to=${new Date(t * 1000).toISOString()}`)
        .then((d) => { setData(d); setErr(null); }).catch((e) => setErr(e.message));
    };
    load();
    if (!live) return;
    const iv = setInterval(load, (range[1] - range[0]) <= 6 * 3600 ? 5000 : 60000);
    return () => clearInterval(iv);
  }, [sel, range, live]);
  useEffect(() => { window.history.replaceState(null, '', `#/trends?tags=${sel.join(',')}${live ? '' : `&from=${Math.round(range[0])}&to=${Math.round(range[1])}`}`); }, [sel, range, live]);

  const units = useMemo(() => [...new Set((data?.tags ?? []).map((t) => t.unit))], [data]);
  const { series, lines, ranges } = useMemo(() => {
    const series: ChartSeries[] = [];
    const lines: ChartLine[] = [];
    const ranges: ChartRange[] = [];
    if (!data) return { series, lines, ranges };
    data.series.forEach((s, i) => {
      const meta = data.tags.find((t) => t.id === s.tagId);
      const axis = units.length > 1 && meta && units.indexOf(meta.unit) > 0 ? 1 : 0;
      series.push({ label: meta ? tagLabel(meta.name) : String(s.tagId), t: s.t, v: s.v, lo: s.lo, hi: s.hi, color: COLORS[i % COLORS.length]!, axis, unit: meta?.unit });
      if (data.series.length <= 2) {
        const l = data.limits.find((x) => x.tagId === s.tagId);
        if (l) for (const [k, c, lab] of [['actionHi', '#c0352b', 'action hi'], ['actionLo', '#c0352b', 'action lo'], ['alertHi', '#b7791f', 'alert hi'], ['alertLo', '#b7791f', 'alert lo']] as const) {
          const val = l[k];
          if (val != null) lines.push({ value: val, color: c, label: `${meta?.name.split('.').pop()} ${lab} ${num(val)}`, axis });
        }
      }
    });
    for (const a of data.alarms) ranges.push({ from: new Date(a.start).getTime() / 1000, to: a.end ? new Date(a.end).getTime() / 1000 : serverNowMs() / 1000, color: a.level === 'action' ? '#c0352b22' : '#f7941d22' });
    return { series, lines, ranges };
  }, [data, units]);

  const toggle = (id: number) => setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : s.length >= 12 ? s : [...s, id]));
  const csv = () => {
    if (!data) return;
    // plant time (ISO 8601 with its offset) and values rounded to 6 significant digits (no float noise), with the unit
    const r6 = (x: number | null | undefined) => (x == null ? '' : String(+x.toPrecision(6)));
    const rows = ['tag,unit,time_plant,value,min,max'];
    for (const s of data.series) {
      const meta = data.tags.find((t) => t.id === s.tagId);
      s.t.forEach((t, i) => rows.push(`${meta?.name},${meta?.unit ?? ''},${plantIso(t)},${r6(s.v[i])},${r6(s.lo?.[i])},${r6(s.hi?.[i])}`));
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\uFEFF' + rows.join('\n')], { type: 'text/csv;charset=utf-8' }));
    a.download = 'trend.csv';
    a.click();
  };
  const shown = tags.filter((t) => t.dataType !== 'text' && (!filter || tagLabel(t.name).toLowerCase().includes(filter.toLowerCase())));
  const span = range[1] - range[0];
  return (
    <>
      <h1>Trends</h1>
      <div className="split">
        <div className="card">
          <div className="row" style={{ margin: 0, justifyContent: 'space-between' }}>
            <div className="pill-row">{RANGES.map(([k, s]) => <button key={k} className={live && Math.abs(span - s) < 2 ? 'on' : ''}
              onClick={() => { setLive(true); setRange([serverNowMs() / 1000 - s, serverNowMs() / 1000]); }}>{k}</button>)}</div>
            <div className="pill-row">
              {!live && <button onClick={() => { setLive(true); setRange([serverNowMs() / 1000 - span, serverNowMs() / 1000]); }}>Back to live</button>}
              <button onClick={csv} disabled={!data}>Export CSV</button></div>
          </div>
          {err && <p className="error">{err}</p>}
          {!sel.length && <p className="muted">Pick tags on the right (up to 12) to compare them.</p>}
          {data && <Chart series={series} lines={lines} ranges={ranges} height={420} onZoom={(a, b) => { setLive(false); setRange([a, b]); }} />}
          {data && <BatchStrip machines={machines.filter((m) => sel.some((id) => tags.find((x) => x.id === id)?.machineId === m.id))}
            from={live ? serverNowMs() / 1000 - span : range[0]} to={live ? serverNowMs() / 1000 : range[1]} onPick={(a, b) => { setLive(false); setRange([a, b]); }} />}
          {data && <p className="muted small">{when(range[0] * 1000)} – {live ? 'now (live)' : when(range[1] * 1000)} · source: {[...new Set(data.series.map((s) => s.source))].join(', ')}
            {' '}(raw up to 6 h, 1-minute summaries up to 8 days, then 1-hour; the shaded band is min–max) · drag on the chart to zoom, double-click to reset.
            {data.alarms.length ? ` · ${data.alarms.length} alarm periods shaded.` : ''}</p>}
          {data && <table className="register"><thead><tr><th>Tag</th><th>Last</th><th>Min</th><th>Max</th><th>Mean</th></tr></thead><tbody>
            {data.series.map((s, i) => {
              const v = s.v.filter((x): x is number => x != null);
              const meta = data.tags.find((t) => t.id === s.tagId);
              return <tr key={s.tagId}><td><span className="legend-dot" style={{ background: COLORS[i % COLORS.length] }} />{tagLabel(meta?.name)}</td>
                <td>{num(v[v.length - 1], meta?.unit)}</td><td>{num(Math.min(...(s.lo?.filter((x): x is number => x != null) ?? v)))}</td>
                <td>{num(Math.max(...(s.hi?.filter((x): x is number => x != null) ?? v)))}</td><td>{num(v.length ? v.reduce((a, b) => a + b, 0) / v.length : null)}</td></tr>;
            })}</tbody></table>}
        </div>
        <div className="card">
          <h2>Tags</h2>
          <input placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <div className="tagpick">
            {machines.map((m) => {
              const mt = shown.filter((t) => t.machineId === m.id);
              if (!mt.length) return null;
              return <div key={m.id}><b className="small">{m.code}</b>{mt.map((t) => <label key={t.id} className="check">
                <input type="checkbox" checked={sel.includes(t.id)} onChange={() => toggle(t.id)} />{short(t.name)}
                <span className="muted small">{t.unit}{t.kind === 'calc' ? ' · calc' : ''}</span></label>)}</div>;
            })}
          </div>
          {sel.length > 0 && <button onClick={() => setSel([])}>Clear</button>}
        </div>
      </div>
    </>
  );
}
