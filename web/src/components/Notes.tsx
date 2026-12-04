import { useEffect, useState } from 'react';
import { get, post } from '../api.js';
import { when } from '../fmt.js';
import { SignDialog } from './Sign.js';
import { decisionText, type Note } from '../pages/Snapshot.js';

// C2: deviation notes (exceptions). An action excursion, or an anomaly of an approved model during a batch, waits here
// for a person: Send to Deviations (it is filed there once) or Close with a reason and an e-signature.
export function NotesCard({ canDecide }: { canDecide: boolean }) {
  const [all, setAll] = useState(false);
  const [rows, setRows] = useState<Note[]>([]);
  const [closing, setClosing] = useState<Note | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = () => get<Note[]>(`/api/deviation-notes?decision=${all ? 'all' : 'open'}`).then(setRows).catch((e) => setErr(e.message));
  useEffect(() => { void load(); }, [all]);
  const send = async (n: Note) => { try { await post(`/api/deviation-notes/${n.id}/send`); void load(); } catch (e) { setErr((e as Error).message); } };
  return <div className="card">
    <div className="card-head"><h2>Deviation notes</h2>
      <div className="pill-row"><button className={!all ? 'on' : ''} onClick={() => setAll(false)}>Open</button><button className={all ? 'on' : ''} onClick={() => setAll(true)}>All</button></div></div>
    <p className="muted small">An action excursion (one note per tag and batch, or per tag and day without a batch) or an anomaly of an approved model during a batch.
      Send it to Deviations, or close it with a reason and an e-signature. Nothing is sent on its own.</p>
    {err && <p className="error small">{err}</p>}
    {!rows.length && <p className="muted small">{all ? 'No notes yet.' : 'No open notes.'}</p>}
    {rows.map((n) => <div key={n.id} className={`finding ${n.decision === 'open' ? 'alarm' : 'info'}`}>
      <b className="small">{n.title}</b>
      <span className="small">{n.batchNo ? <>Batch <b>{n.batchNo}</b>{n.product ? ` · ${n.product}` : ''}{n.step ? ` · ${n.step}` : ''}</> : 'No batch running'} · {when(n.eventAt)}
        {n.events > 1 ? ` · ${n.events} excursions` : ''}</span>
      {n.decision !== 'open' && <span className="small muted">{decisionText(n)}</span>}
      <span className="actions-cell compact"><a className="button" href={`#/snapshot/${n.id}`}>Snapshot</a>
        {n.decision === 'open' && canDecide && <><button className="primary" onClick={() => send(n)}>Send to Deviations</button><button onClick={() => setClosing(n)}>Close (sign)</button></>}</span>
    </div>)}
    {closing && <SignDialog action="note.close" payload={{ noteId: closing.id }} title={`Close without a deviation: ${closing.title}`} onClose={() => setClosing(null)} />}
  </div>;
}
