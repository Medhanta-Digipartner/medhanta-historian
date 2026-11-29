import { useEffect, useRef } from 'react';
import uPlot from 'uplot';

// Time-series chart (uPlot: small and fast). Drag to zoom, double-click to reset. Optional min/max band per series,
// horizontal limit lines, and shaded time ranges (alarms, batches).
export interface ChartSeries { label: string; t: number[]; v: (number | null)[]; lo?: (number | null)[]; hi?: (number | null)[]; color: string; axis?: 0 | 1; unit?: string; dash?: boolean }
export interface ChartLine { value: number; color: string; label: string; axis?: 0 | 1 }
export interface ChartRange { from: number; to: number; color: string }

export const COLORS = ['#e8500f', '#1f63b8', '#17803d', '#6b46c1', '#b7791f', '#0f766e', '#be185d', '#475569', '#9a3412', '#4338ca', '#15803d', '#a16207'];

function merge(series: ChartSeries[]) {
  // align every series on one time axis (uPlot needs a shared x)
  const xs = [...new Set(series.flatMap((s) => s.t))].sort((a, b) => a - b);
  const at = new Map(xs.map((x, i) => [x, i]));
  const cols: (number | null)[][] = [];
  for (const s of series) {
    const v: (number | null)[] = new Array(xs.length).fill(undefined);
    s.t.forEach((t, i) => { v[at.get(t)!] = s.v[i] ?? null; });
    cols.push(v);
    if (s.lo && s.hi) {
      const lo: (number | null)[] = new Array(xs.length).fill(undefined);
      const hi: (number | null)[] = new Array(xs.length).fill(undefined);
      s.t.forEach((t, i) => { lo[at.get(t)!] = s.lo![i] ?? null; hi[at.get(t)!] = s.hi![i] ?? null; });
      cols.push(lo, hi);
    }
  }
  return [xs, ...cols] as uPlot.AlignedData;
}

export function Chart({ series, lines = [], ranges = [], height = 320, xIsTime = true, onZoom, onPick }: {
  series: ChartSeries[]; lines?: ChartLine[]; ranges?: ChartRange[]; height?: number; xIsTime?: boolean;
  onZoom?: (from: number, to: number) => void; onPick?: (t: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    const twoAxes = series.some((s) => s.axis === 1);
    const s: uPlot.Series[] = [{}];
    const bands: uPlot.Band[] = [];
    for (const x of series) {
      s.push({ label: x.label, stroke: x.color, width: 1.6, scale: x.axis === 1 ? 'y2' : 'y', spanGaps: false, dash: x.dash ? [6, 4] : undefined,
        value: (_u, v) => (v == null ? '-' : `${+v.toPrecision(5)}${x.unit ? ' ' + x.unit : ''}`) });
      if (x.lo && x.hi) {
        s.push({ label: `${x.label} min`, stroke: 'transparent', scale: x.axis === 1 ? 'y2' : 'y', show: true, value: () => '' });
        s.push({ label: `${x.label} max`, stroke: 'transparent', scale: x.axis === 1 ? 'y2' : 'y', value: () => '' });
        bands.push({ series: [s.length - 1, s.length - 2], fill: x.color + '22' });
      }
    }
    const drawExtras = (u: uPlot) => {
      const c = u.ctx;
      c.save();
      for (const r of ranges) {
        const x0 = u.valToPos(r.from, 'x', true), x1 = u.valToPos(r.to, 'x', true);
        c.fillStyle = r.color;
        c.fillRect(Math.max(x0, u.bbox.left), u.bbox.top, Math.max(1, Math.min(x1, u.bbox.left + u.bbox.width) - Math.max(x0, u.bbox.left)), u.bbox.height);
      }
      for (const l of lines) {
        const y = u.valToPos(l.value, l.axis === 1 ? 'y2' : 'y', true);
        if (y < u.bbox.top || y > u.bbox.top + u.bbox.height) continue;
        c.strokeStyle = l.color; c.setLineDash([5, 4]); c.lineWidth = 1.2;
        c.beginPath(); c.moveTo(u.bbox.left, y); c.lineTo(u.bbox.left + u.bbox.width, y); c.stroke();
        c.fillStyle = l.color; c.font = `${11 * devicePixelRatio}px system-ui`; c.textAlign = 'right'; c.fillText(l.label, u.bbox.left + u.bbox.width - 6, y - 4);
      }
      c.restore();
    };
    const opts: uPlot.Options = {
      width: ref.current.clientWidth, height, series: s, bands,
      scales: { x: { time: xIsTime }, y: { auto: true }, ...(twoAxes ? { y2: { auto: true } } : {}) },
      axes: [{ stroke: '#666b73', grid: { stroke: '#f0ece9' }, ...(xIsTime ? {} : { values: (_u, v) => v.map((x) => `${(x / 3600).toFixed(1)} h`) }) },
        { stroke: '#666b73', grid: { stroke: '#f0ece9' }, size: 60 }, ...(twoAxes ? [{ scale: 'y2', side: 1, stroke: '#666b73', grid: { show: false }, size: 60 } as uPlot.Axis] : [])],
      cursor: { drag: { x: true, y: false } },
      legend: { live: true },
      tzDate: (ts) => uPlot.tzDate(new Date(ts * 1000), 'Asia/Kolkata'),
      hooks: {
        draw: [drawExtras],
        setSelect: [(u) => {
          if (u.select.width > 5 && onZoom) {
            onZoom(u.posToVal(u.select.left, 'x'), u.posToVal(u.select.left + u.select.width, 'x'));
            u.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
          }
        }],
      },
    };
    plot.current?.destroy();
    plot.current = new uPlot(opts, merge(series), ref.current);
    const el = ref.current;
    const click = () => { const i = plot.current?.cursor.idx; if (i != null && onPick) onPick((plot.current!.data[0] as number[])[i]!); };
    el.addEventListener('click', click);
    const ro = new ResizeObserver(() => plot.current?.setSize({ width: el.clientWidth, height }));
    ro.observe(el);
    return () => { ro.disconnect(); el.removeEventListener('click', click); plot.current?.destroy(); plot.current = null; };
  }, [series, lines, ranges, height, xIsTime]);
  return <div ref={ref} className="chart-box" />;
}

/** Tiny inline sparkline (SVG) for live tiles. */
export function Spark({ points, color = '#e8500f', w = 120, h = 32 }: { points: [number, number][]; color?: string; w?: number; h?: number }) {
  const v = points.map((p) => p[1]).filter((x) => x != null && Number.isFinite(x));
  if (v.length < 2) return <svg width={w} height={h} />;
  const lo = Math.min(...v), hi = Math.max(...v), t0 = points[0]![0], t1 = points[points.length - 1]![0];
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${((p[0] - t0) / Math.max(1, t1 - t0)) * w},${h - 3 - ((p[1] - lo) / (hi - lo || 1)) * (h - 6)}`).join('');
  return <svg width={w} height={h} className="spark"><path d={d} fill="none" stroke={color} strokeWidth="1.5" /></svg>;
}
