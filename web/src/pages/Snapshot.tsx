import { useEffect, useState } from 'react';
import { get } from '../api.js';
import { num, when, tagLabel } from '../fmt.js';
import { Chart, COLORS, type ChartLine } from '../components/Chart.js';

// C2: the trend snapshot kept with a deviation note (the link Deviations shows the investigator).
export interface Note { id: number; source: string; machineId: number; equipmentCode: string; batchNo: string | null; product: string; step: string | null; title: string; note: string;
  eventAt: string; lastAt: string; events: number; notedAt: string; decision: string; decidedAt: string | null; decidedBy: string | null; reason: string | null;
  snapshot?: { from: number; to: number; tags: { id: number; name: string; unit: string; t: number[]; v: (number | null)[] }[];
    limits: { tagId: number; alertLo: number | null; alertHi: number | null; actionLo: number | null; actionHi: number | null }[]; marks: { start: number; end: number | null; label: string }[] } }

export const decisionText = (n: Note) => n.decision === 'sent' ? `sent to Deviations by ${n.decidedBy}, ${when(n.decidedAt)}`
  : n.decision === 'closed' ? `closed by ${n.decidedBy}, ${when(n.decidedAt)} (signed): ${n.reason}` : 'open: waiting for a decision';

export function Snapshot({ id }: { id: number }) {
  const [n, setN] = useState<Note | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { get<Note>(`/api/deviation-notes/${id}`).then(setN).catch((e) => setErr(e.message)); }, [id]);
  if (err) return <p className="error">{err}</p>;
  if (!n?.snapshot) return <p className="muted">Loading ...</p>;
  const s = n.snapshot;
  const lines: ChartLine[] = [];
  if (s.tags.length === 1) {
    const l = s.limits.find((x) => x.tagId === s.tags[0]!.id);
    if (l) for (const [k, c, lab] of [['actionHi', '#c0352b', 'action hi'], ['actionLo', '#c0352b', 'action lo'], ['alertHi', '#b7791f', 'alert hi'], ['alertLo', '#b7791f', 'alert lo']] as const)
      if (l[k] != null) lines.push({ value: l[k]!, color: c, label: `${lab} ${num(l[k])}` });
  }
  return <>
    <h1>Deviation note {n.id}</h1>
    <div className="card">
      <h2>{n.title}</h2>
      <p>{n.note}</p>
      <p className="small">{n.batchNo ? <>Batch <b>{n.batchNo}</b>{n.product ? ` · ${n.product}` : ''}{n.step ? ` · ${n.step}` : ''} · </> : 'No batch · '}
        {when(n.eventAt)}{n.events > 1 ? ` (${n.events} events, last ${when(n.lastAt)})` : ''}</p>
      <p className="small"><span className={`chip ${n.decision === 'open' ? 'chip-warn' : n.decision === 'sent' ? 'chip-info' : 'chip-ok'} wrap`}>{decisionText(n)}</span></p>
    </div>
    <div className="card">
      <h2>Trend snapshot</h2>
      {s.tags.length ? <Chart height={340} lines={lines} ranges={s.marks.map((m) => ({ from: m.start, to: m.end ?? m.start + 60, color: '#c0352b22' }))}
        series={s.tags.map((t, i) => ({ label: tagLabel(t.name), t: t.t, v: t.v, color: COLORS[i % COLORS.length]!, unit: t.unit }))} />
        : <p className="muted">No tags in the snapshot.</p>}
      <p className="muted small">1-minute means kept with the note when it was raised ({when(s.from * 1000)} – {when(s.to * 1000)}); the shaded band is the event.
        <a href={`#/trends?tags=${s.tags.map((t) => t.id).join(',')}&from=${Math.round(s.from)}&to=${Math.round(s.to)}`}> Open the live trend</a> (raw data, while it is kept).</p>
    </div>
  </>;
}
