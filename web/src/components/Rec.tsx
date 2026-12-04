import { useEffect, useState } from 'react';
import { get, post } from '../api.js';
import { days, num, when } from '../fmt.js';

// A predictive maintenance recommendation: what to do, by when, priority, why, and the effect if ignored,
// with Plan it / Done / Dismiss for people with the right.
export interface Rec {
  id: number; machineId: number; modelId: number; status: string; priority: string; due: string; createdAt: string; updatedAt: string;
  plannedFor: string | null; plannedBy: string | null; assignee: string | null; closedAt: string | null; closedBy: string | null; closeNote: string | null;
  partChanged: boolean; mode: string; action: string; checks: string; effect: string;
  /** The LEAD work order planned from this recommendation (null: none, or LEAD not linked). */
  lead?: { number: string; status: string | null; targetDate: string | null; assignee: string | null } | null;
  machine?: { code: string; name: string } | null;
  evidence: { signal: string; status: string; value: number | null; corrected?: boolean; baseline: number | null; threshold: number | null; progress_pct: number | null;
    onset: number | null; rul_days: number | null; rul_range_days: (number | null)[] | null; rate_days?: number | null; reset_at: number | null; note: string | null;
    planned_stop: string | null; effect: string };
}
export const PRIO_CHIP: Record<string, string> = { urgent: 'chip-bad', high: 'chip-warn', medium: 'chip-info', low: '' };
const day = (d: string | null) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '-');

export function why(e: Rec['evidence']) {
  // the value the analysis uses: the typical (median) value over the last 6 running hours, not one reading
  const parts = [`${e.signal} is ${num(e.value)} (typical of the last 6 running hours${e.corrected ? ', corrected for product' : ''})`];
  if (e.baseline != null) parts.push(`normal ${num(e.baseline)}`);
  if (e.threshold != null) parts.push(`failure threshold ${num(e.threshold)}`);
  if (e.progress_pct != null) parts.push(`${e.progress_pct} % of the way`);
  if (e.onset) parts.push(`wear started ${when(e.onset * 1000)}`);
  if (e.rul_days === 0 || (e.progress_pct != null && e.progress_pct >= 100)) parts.push('past the failure threshold: due now (overdue)');
  else if (e.rul_days != null) parts.push(`about ${days(e.rul_days)} left${e.rul_range_days ? ` (likely ${days(e.rul_range_days[0])}–${e.rul_range_days[1] == null ? 'more' : days(e.rul_range_days[1])})` : ''}`);
  else if (e.rate_days != null) parts.push(`at the current rate about ${days(e.rate_days)} to the threshold (sooner if the wear speeds up)`);
  else if (e.note) parts.push(e.note);
  return parts.join(' · ');
}

/** "Planned in LEAD: WO-26-0005 (by 23 Dec 2026, Imran Shaikh)"; a closed work order says so. */
export function leadText(w: NonNullable<Rec['lead']>) {
  const more = [w.targetDate ? `by ${day(w.targetDate)}` : '', w.assignee ?? ''].filter(Boolean).join(', ');
  return `${w.status === 'closed' ? 'Done in LEAD' : 'Planned in LEAD'}: ${w.number}${more ? ` (${more})` : ''}`;
}

export function RecBox({ rec, canPlan, onChange, compact }: { rec: Rec; canPlan: boolean; onChange: () => void; compact?: boolean }) {
  const [dlg, setDlg] = useState<'plan' | 'done' | 'dismiss' | null>(null);
  const [date, setDate] = useState(String(rec.due).slice(0, 10));
  const [who, setWho] = useState(rec.assignee ?? '');
  const [note, setNote] = useState('');
  const [part, setPart] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [people, setPeople] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => { if (dlg === 'plan' && !people.length) get<typeof people>('/api/people').then(setPeople).catch(() => {}); }, [dlg]);
  const send = async (path: string, body: object) => {
    try { await post(`/api/maintenance/${rec.id}/${path}`, body); setDlg(null); onChange(); } catch (e) { setErr((e as Error).message); }
  };
  const e = rec.evidence;
  return (
    <div className={`recbox prio-${rec.priority}`}>
      <div className="rec-head"><span className={`chip ${PRIO_CHIP[rec.priority]}`}>{rec.priority}</span>
        <b>{rec.action}</b></div>
      <div className="small"><b>By {day(rec.due)}</b>{e.planned_stop ? ` (at the planned stop expected ${when(e.planned_stop)}, before the safety date)` : ''}
        {rec.lead ? <> · <span className="chip chip-info">{leadText(rec.lead)}</span></>
          : rec.status === 'planned' ? <> · <span className="chip chip-info">planned {day(rec.plannedFor)}, {rec.assignee}</span></> : null}</div>
      {!compact && rec.checks && <div className="small">Also: {rec.checks}</div>}
      <div className="small muted">Why: {why(e)}</div>
      <div className="small muted">If ignored: {rec.effect} {e.effect ? `(${e.effect})` : ''}</div>
      {canPlan && (rec.status === 'open' || rec.status === 'planned') && <div className="row inline-row">
        {!rec.lead && <button onClick={() => setDlg('plan')}>{rec.status === 'planned' ? 'Re-plan' : 'Plan it'}</button>}
        <button className="primary" onClick={() => setDlg('done')}>Done</button>
        <button onClick={() => setDlg('dismiss')}>Dismiss</button></div>}
      {dlg && <div className="overlay" onClick={() => setDlg(null)}><div className="card dialog" onClick={(ev) => ev.stopPropagation()}>
        <h2>{dlg === 'plan' ? 'Plan the maintenance' : dlg === 'done' ? 'Maintenance done' : 'Dismiss the recommendation'}</h2>
        <p className="small"><b>{rec.machine?.code ?? ''}</b> {rec.action}</p>
        {dlg === 'plan' && <><label>Date<input type="date" value={date} onChange={(ev) => setDate(ev.target.value)} /></label>
          <label>Who<select value={who} onChange={(ev) => setWho(ev.target.value)}><option value="">Pick a person</option>
            {who && !people.some((p) => p.name === who) && <option value={who}>{who}</option>}
            {people.map((p) => <option key={p.id} value={p.name}>{p.name}</option>)}</select></label></>}
        {dlg === 'done' && <><label>What was done<textarea value={note} onChange={(ev) => setNote(ev.target.value)} placeholder="e.g. drive-end bearing replaced, alignment checked" /></label>
          <label className="check"><input type="checkbox" checked={part} onChange={(ev) => setPart(ev.target.checked)} />A part was changed (the wear trend starts again from now)</label></>}
        {dlg === 'dismiss' && <label>Reason<textarea value={note} onChange={(ev) => setNote(ev.target.value)} placeholder="why no action is needed" /></label>}
        {err && <p className="error">{err}</p>}
        <div className="actions"><button onClick={() => setDlg(null)}>Cancel</button>
          <button className="primary" disabled={dlg === 'plan' ? !who : note.trim().length < 3} onClick={() => (dlg === 'plan' ? send('plan', { date, assignee: who }) : dlg === 'done' ? send('done', { note, partChanged: part }) : send('dismiss', { reason: note }))}>Save</button></div>
      </div></div>}
    </div>
  );
}
