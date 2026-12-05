import { useEffect, useState } from 'react';
import { get, post } from '../api.js';
import { dur, num, UNSIGNED_LIMIT, when, tagLabel } from '../fmt.js';
import { SignDialog } from '../components/Sign.js';
import { can, type Me } from '../App.js';
import { NotesCard } from '../components/Notes.js';
import { serverNowMs } from '../clock.js';

interface Alarm { id: number; tagId: number; tag: string; unit: string; level: string; direction: string; limit: number; start: string; end: string | null; worst: number;
  durationS: number; batchNo?: string | null; batchProduct?: string | null; batchStep?: string | null; ackBy: string | null; ackAt: string | null; ackComment: string | null; ackSignatureId: number | null; unsignedLimit?: boolean }

export function Alarms({ me }: { me: Me }) {
  const [state, setState] = useState<'unacked' | 'open' | 'all'>('unacked');
  const [rows, setRows] = useState<Alarm[]>([]);
  const [ack, setAck] = useState<Alarm | null>(null);
  const [comment, setComment] = useState('');
  const [sign, setSign] = useState<Alarm | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = () => get<Alarm[]>(`/api/alarms?state=${state}`).then(setRows).catch((e) => setErr(e.message));
  useEffect(() => { void load(); const t = setInterval(load, 10000); return () => clearInterval(t); }, [state]);
  const doAck = async () => {
    try { await post(`/api/alarms/${ack!.id}/ack`, { comment }); setAck(null); setComment(''); void load(); } catch (e) { setErr((e as Error).message); }
  };
  const trend = (a: Alarm) => {
    const s = new Date(a.start).getTime() / 1000, e = a.end ? new Date(a.end).getTime() / 1000 : serverNowMs() / 1000;
    const pad = Math.max(1800, (e - s) * 0.5);
    return `#/trends?tags=${a.tagId}&from=${Math.round(s - pad)}&to=${Math.round(e + pad)}`;
  };
  return (
    <>
      <h1>Alarms and excursions</h1>
      <NotesCard canDecide={can(me, 'historian.alarm.ack')} />
      <div className="subtabs">{(['unacked', 'open', 'all'] as const).map((s) =>
        <button key={s} className={state === s ? 'on' : ''} onClick={() => setState(s)}>{{ unacked: 'To acknowledge', open: 'Active now', all: 'All' }[s]}</button>)}</div>
      {err && <p className="error">{err}</p>}
      <p className="muted small">An alarm opens when a good value stays past the tag's signed limit for its delay, and closes when the value is back inside.
        Only limits approved with an e-signature are used (Set-up shows any that are not signed). Action alarms are acknowledged with an e-signature.
        {rows.some((a) => a.unsignedLimit) && ` Alarms marked "${UNSIGNED_LIMIT}" came from an older release that also used unsigned limits; they can still be acknowledged.`}</p>
      <div className="table-wrap"><table><thead><tr><th>Tag</th><th>Level</th><th>Started</th><th>Duration</th><th>Worst / limit</th><th>Acknowledged</th><th></th></tr></thead>
        <tbody>{rows.map((a) => (
          <tr key={a.id} className={a.level === 'action' && !a.end ? 'breakdown' : ''}>
            <td><b>{tagLabel(a.tag)}</b>{a.batchNo && <div className="small muted">Batch {a.batchNo}{a.batchStep ? ` · ${a.batchStep}` : ''}</div>}</td>
            <td><span className={`chip ${a.level === 'action' ? 'chip-bad' : 'chip-warn'}`}>{a.level} {a.direction === 'hi' ? 'high' : 'low'}</span>{!a.end && <div className="small">active</div>}</td>
            <td className="nowrap">{when(a.start)}</td><td>{dur(a.durationS)}</td>
            <td>{num(a.worst, a.unit)} <span className="muted">/ {num(a.limit)}</span>{a.unsignedLimit && <div><span className="chip chip-warn wrap small">{UNSIGNED_LIMIT}</span></div>}</td>
            <td>{a.ackBy ? <span className="small">{a.ackBy}, {when(a.ackAt)}{a.ackSignatureId ? ' (signed)' : ''}<div className="muted">{a.ackComment}</div></span> : <span className="muted">-</span>}</td>
            <td className="actions-cell"><a className="button" href={trend(a)}>Trend</a>
              {!a.ackBy && can(me, 'historian.alarm.ack') && <button className="primary" onClick={() => (a.level === 'action' ? setSign(a) : setAck(a))}>
                {a.level === 'action' ? 'Acknowledge (sign)' : 'Acknowledge'}</button>}</td>
          </tr>))}
          {!rows.length && <tr><td colSpan={7} className="muted">Nothing here.</td></tr>}</tbody></table></div>
      {ack && <div className="overlay" onClick={() => setAck(null)}><div className="card dialog" onClick={(e) => e.stopPropagation()}>
        <h2>Acknowledge alarm</h2><p>{tagLabel(ack.tag)}: {ack.level} {ack.direction === 'hi' ? 'high' : 'low'}, worst {num(ack.worst, ack.unit)}</p>
        <label>Comment (what was seen or done)<textarea value={comment} onChange={(e) => setComment(e.target.value)} /></label>
        <div className="actions"><button onClick={() => setAck(null)}>Cancel</button><button className="primary" disabled={comment.trim().length < 3} onClick={doAck}>Acknowledge</button></div>
      </div></div>}
      {sign && <SignAck alarm={sign} onClose={() => setSign(null)} />}
    </>
  );
}

function SignAck({ alarm, onClose }: { alarm: Alarm; onClose: () => void }) {
  const [comment, setComment] = useState('');
  const [ready, setReady] = useState(false);
  if (ready) return <SignDialog action="alarm.ack" payload={{ alarmId: alarm.id, comment }} title={`Acknowledge action alarm ${tagLabel(alarm.tag)} (worst ${num(alarm.worst, alarm.unit)}, limit ${num(alarm.limit)}): "${comment}"`} onClose={onClose} />;
  return <div className="overlay" onClick={onClose}><div className="card dialog" onClick={(e) => e.stopPropagation()}>
    <h2>Acknowledge action alarm</h2><p>{tagLabel(alarm.tag)}: worst {num(alarm.worst, alarm.unit)} past the action limit {num(alarm.limit)}. If product may be affected, report it in DIVE.</p>
    <label>Comment (what was seen or done)<textarea value={comment} onChange={(e) => setComment(e.target.value)} /></label>
    <div className="actions"><button onClick={onClose}>Cancel</button><button className="primary" disabled={comment.trim().length < 3} onClick={() => setReady(true)}>Next: sign</button></div>
  </div></div>;
}
