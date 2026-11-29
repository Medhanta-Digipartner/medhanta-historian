import { useEffect, useState } from 'react';
import { get, post } from '../api.js';
import { when } from '../fmt.js';
import { PRIO_CHIP, RecBox, why, type Rec } from '../components/Rec.js';
import { can, type Me } from '../App.js';

// Maintenance plan: every open predictive maintenance recommendation across the machines, by priority and due date;
// and the failure-mode library (what to do for each kind of wear), edited by engineers (audited, versioned).

interface Mode { key: string; version: number; name: string; action: string; checks: string; effect: string; repairHours: number; active: boolean; createdBy: string; createdAt: string }

export function Maintenance({ me }: { me: Me }) {
  const [tab, setTab] = useState<'open' | 'all' | 'modes'>('open');
  const [recs, setRecs] = useState<Rec[]>([]);
  const [modes, setModes] = useState<Mode[]>([]);
  const [edit, setEdit] = useState<Mode | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = () => {
    if (tab === 'modes') get<Mode[]>('/api/failure-modes').then(setModes).catch((e) => setErr(e.message));
    else get<Rec[]>(`/api/maintenance?state=${tab}`).then(setRecs).catch((e) => setErr(e.message));
  };
  useEffect(() => { load(); const t = setInterval(load, 60_000); return () => clearInterval(t); }, [tab]);
  const plan = can(me, 'historian.maintenance.plan');
  return (
    <>
      <h1>Maintenance plan</h1>
      <p className="muted small">Predictive maintenance from the wear watches: what to do, by when (remaining life minus a safety margin, or the next planned
        stop if that comes first), priority, why, and the effect if ignored. Suggestions for the maintenance team; marking one done with a part change restarts
        the wear trend of that watch.</p>
      <div className="subtabs">
        <button className={tab === 'open' ? 'on' : ''} onClick={() => setTab('open')}>Open</button>
        <button className={tab === 'all' ? 'on' : ''} onClick={() => setTab('all')}>All</button>
        <button className={tab === 'modes' ? 'on' : ''} onClick={() => setTab('modes')}>Failure-mode library</button>
      </div>
      {err && <p className="error">{err}</p>}
      {tab !== 'modes' && <>
        {!recs.length && <p className="muted">No {tab === 'open' ? 'open ' : ''}recommendations. They appear when an approved wear watch sees a part wearing.</p>}
        <div className="grid2">{recs.map((r) => (
          <div key={r.id} className="card">
            <div className="card-head"><h2>{r.machine?.code} <span className="muted" style={{ fontWeight: 400, fontSize: '.9rem' }}>{r.mode}</span></h2>
              {r.status !== 'open' && <span className={`chip ${r.status === 'planned' ? 'chip-info' : 'chip-ok'}`}>{r.status}</span>}</div>
            {r.status === 'open' || r.status === 'planned' ? <RecBox rec={r} canPlan={plan} onChange={load} />
              : <div className="small"><b>{r.action}</b><div className="muted">Why it was raised: {why(r.evidence)}</div>
                <div>{r.status} {when(r.closedAt)} by {r.closedBy}: {r.closeNote}{r.partChanged ? ' (part changed)' : ''}</div></div>}
            <div className="row inline-row"><a className="button" href={`#/machine/${r.machineId}`}>Machine</a><a className="button" href={`#/ml?machine=${r.machineId}`}>Wear trend</a></div>
          </div>))}</div>
      </>}
      {tab === 'modes' && <>
        <div className="table-wrap"><table className="register"><thead><tr><th>Failure mode</th><th>What to do</th><th>Also check</th><th>If ignored</th><th>Repair h</th><th>Version</th><th></th></tr></thead><tbody>
          {modes.map((m) => <tr key={m.key} className={m.active ? '' : 'superseded'}><td><b>{m.name}</b><div className="muted small">{m.key}</div></td><td>{m.action}</td><td>{m.checks}</td><td>{m.effect}</td>
            <td>{m.repairHours}</td><td className="small">v{m.version}<div className="muted">{m.createdBy}</div></td>
            <td>{can(me, 'historian.model.train') && <button onClick={() => setEdit(m)}>Edit</button>}</td></tr>)}
        </tbody></table></div>
        {can(me, 'historian.model.train') && <button onClick={() => setEdit({ key: '', version: 0, name: '', action: '', checks: '', effect: '', repairHours: 4, active: true, createdBy: '', createdAt: '' })}>Add a failure mode</button>}
      </>}
      {edit && <ModeDialog mode={edit} onClose={() => setEdit(null)} onDone={() => { setEdit(null); load(); }} />}
    </>
  );
}

function ModeDialog({ mode, onClose, onDone }: { mode: Mode; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ ...mode, reason: '' });
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    try {
      await post('/api/failure-modes', { key: f.key, name: f.name, action: f.action, checks: f.checks, effect: f.effect, repairHours: Number(f.repairHours), active: f.active, reason: f.reason });
      onDone();
    } catch (e) { setErr((e as Error).message); }
  };
  return <div className="overlay" onClick={onClose}><div className="card dialog wide" onClick={(e) => e.stopPropagation()}>
    <h2>{mode.version ? `Edit ${mode.name}` : 'New failure mode'}</h2>
    {!mode.version && <label>Key (short, lower case)<input value={f.key} onChange={(e) => setF({ ...f, key: e.target.value })} placeholder="e.g. seal_wear" /></label>}
    <label>Name<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
    <label>What to do<textarea value={f.action} onChange={(e) => setF({ ...f, action: e.target.value })} /></label>
    <label>Also check<input value={f.checks} onChange={(e) => setF({ ...f, checks: e.target.value })} /></label>
    <label>If ignored<input value={f.effect} onChange={(e) => setF({ ...f, effect: e.target.value })} /></label>
    <div className="grid2"><label>Repair time if it fails (hours)<input type="number" value={f.repairHours} onChange={(e) => setF({ ...f, repairHours: Number(e.target.value) })} /></label>
      <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} />in use</label></div>
    <label>Reason for the change (audit trail)<input value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></label>
    {err && <p className="error">{err}</p>}
    <div className="actions"><button onClick={onClose}>Cancel</button><button className="primary" disabled={f.reason.trim().length < 3} onClick={save}>Save (new version)</button></div>
  </div></div>;
}
