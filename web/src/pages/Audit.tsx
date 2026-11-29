import { useEffect, useState } from 'react';
import { get } from '../api.js';
import { when } from '../fmt.js';

export function Audit() {
  const [tab, setTab] = useState<'audit' | 'sig'>('audit');
  const [rows, setRows] = useState<{ id: number; at: string; actor: string | null; action: string; objectType: string; objectId: string | null; old: unknown; new: unknown; reason: string | null }[]>([]);
  const [sigs, setSigs] = useState<{ id: number; signedAt: string; signer: string; meaning: string; objectType: string; objectId: string; reason: string; hash: string }[]>([]);
  useEffect(() => { get<typeof rows>('/api/audit?limit=500').then(setRows); get<typeof sigs>('/api/signatures').then(setSigs); }, []);
  return (
    <>
      <h1>Audit trail</h1>
      <p className="muted small">Every change to connections, tags, limits and models, every sign-in and every signature. Insert-only: nothing here can be changed or deleted.
        Raw values are never edited; they are not listed here because they are not changed.</p>
      <div className="subtabs"><button className={tab === 'audit' ? 'on' : ''} onClick={() => setTab('audit')}>Changes</button>
        <button className={tab === 'sig' ? 'on' : ''} onClick={() => setTab('sig')}>E-signatures</button></div>
      {tab === 'audit' ? <div className="table-wrap"><table className="register"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Object</th><th>Reason</th><th>Old → new</th></tr></thead><tbody>
        {rows.map((r) => <tr key={r.id}><td className="nowrap">{when(r.at)}</td><td>{r.actor ?? '-'}</td><td>{r.action}</td><td>{r.objectType} {r.objectId}</td><td>{r.reason ?? '-'}</td>
          <td className="mono">{r.old ? JSON.stringify(r.old).slice(0, 200) + ' → ' : ''}{r.new ? JSON.stringify(r.new).slice(0, 300) : ''}</td></tr>)}</tbody></table></div>
        : <div className="table-wrap"><table className="register"><thead><tr><th>When</th><th>Signer</th><th>Meaning</th><th>Object</th><th>Reason</th><th>Content hash</th></tr></thead><tbody>
          {sigs.map((s) => <tr key={s.id}><td className="nowrap">{when(s.signedAt)}</td><td>{s.signer}</td><td>{s.meaning}</td><td>{s.objectType} {s.objectId}</td><td>{s.reason}</td><td className="mono">{s.hash.slice(0, 16)}…</td></tr>)}</tbody></table></div>}
    </>
  );
}
