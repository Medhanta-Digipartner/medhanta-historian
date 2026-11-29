import { useEffect, useState } from 'react';
import { get } from '../api.js';
import { when } from '../fmt.js';

// A change in words: "field: old -> new" for each field that changed; for a new record its main fields.
const short = (v: unknown): string => {
  if (v == null) return '-';
  if (Array.isArray(v)) return v.length > 3 ? `${v.length} items` : v.map(short).join(', ');
  if (typeof v === 'object') { const o = v as Record<string, unknown>; return String(o.name ?? o.code ?? o.tag ?? `${Object.keys(o).length} fields`); }
  const s = String(v);
  return s.length > 60 ? `${s.slice(0, 57)}...` : s;
};
function Change({ old, now }: { old: unknown; now: unknown }) {
  const o = (old && typeof old === 'object' ? old : {}) as Record<string, unknown>;
  const n = (now && typeof now === 'object' ? now : {}) as Record<string, unknown>;
  const keys = old ? [...new Set([...Object.keys(o), ...Object.keys(n)])].filter((k) => JSON.stringify(o[k]) !== JSON.stringify(n[k]))
    : Object.keys(n);
  if (!keys.length) return <span className="muted">-</span>;
  return <div className="diff">{keys.slice(0, 8).map((k) => <span key={k}><b>{k}</b>: {old ? <>{short(o[k])} → {short(n[k])}</> : short(n[k])}</span>)}
    {keys.length > 8 && <span className="muted">and {keys.length - 8} more</span>}</div>;
}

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
      {tab === 'audit' ? <div className="table-wrap"><table className="register"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Object</th><th>Reason</th><th>Change</th></tr></thead><tbody>
        {rows.map((r) => <tr key={r.id}><td className="nowrap">{when(r.at)}</td><td>{r.actor ?? '-'}</td><td>{r.action}</td><td>{r.objectType} {r.objectId}</td><td>{r.reason ?? '-'}</td>
          <td><Change old={r.old} now={r.new} /></td></tr>)}</tbody></table></div>
        : <div className="table-wrap"><table className="register"><thead><tr><th>When</th><th>Signer</th><th>Meaning</th><th>Object</th><th>Reason</th><th>Content hash</th></tr></thead><tbody>
          {sigs.map((s) => <tr key={s.id}><td className="nowrap">{when(s.signedAt)}</td><td>{s.signer}</td><td>{s.meaning}</td><td>{s.objectType} {s.objectId}</td><td>{s.reason}</td><td className="mono">{s.hash.slice(0, 16)}…</td></tr>)}</tbody></table></div>}
    </>
  );
}
