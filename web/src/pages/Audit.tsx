import { useEffect, useState } from 'react';
import { get } from '../api.js';
import { when } from '../fmt.js';

// A change in words (round 2): "Label: old → new" for each field that changed; for a new record its main fields. Labels in
// words, plant dates in the suite style ("3 Dec 2026"), times as "30 Nov 2026, 22:30 IST", days as "12.5 days".
const LABEL: Record<string, string> = {
  due: 'Due', mode: 'Mode', signal: 'Signal', priority: 'Priority', rul_days: 'Remaining useful life', permissions: 'Rights',
  alertLo: 'Alert low', alertHi: 'Alert high', actionLo: 'Action low', actionHi: 'Action high', delayS: 'Delay (s)', signed: 'Signed',
  itemId: 'Master-data item', code: 'Code', name: 'Name', version: 'Version', kind: 'Kind', endpoint: 'Endpoint', tags: 'Tags',
  machineId: 'Machine', machine_id: 'Machine', collectorId: 'Collector', collector_id: 'Collector',
  comment: 'Comment', bundled: 'Bundled', pass: 'Pass', opened: 'Opened', acknowledgedBySeed: 'Acknowledged by the demo set-up',
};
export const label = (k: string) => LABEL[k] ?? (k.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/^./, (c) => c.toUpperCase()));
const ACTION: Record<string, string> = {
  login: 'Signed in', 'login.refused': 'Sign-in refused', logout: 'Signed out', 'maintenance.recommend': 'Maintenance recommended',
  'maintenance.resolved': 'Maintenance resolved', 'alarm.ack': 'Alarm acknowledged', 'finding.close': 'ML finding closed',
  'limits.seed': 'Limits set (demo)', 'model.train': 'Model trained', 'tag.import': 'Tags imported', 'tag.calc.add': 'Calculated tag added',
  'tag.change': 'Tag changed', 'connection.add': 'Connection added', 'connection.change': 'Connection changed', 'machine.add': 'Machine added',
  'collector.add': 'Collector added', 'collector.key': 'Collector key changed', 'failure_mode.change': 'Failure mode changed',
  'demo.history_alarms': 'Demo alarm history added',
};
export const actionWords = (a: string) => ACTION[a] ?? label(a.replace(/\./g, ' '));
// The historian rights in words (as in the platform's product manifest), for sign-in rows.
const RIGHTS: Record<string, string> = {
  'historian.data.read': 'see data', 'historian.alarm.ack': 'acknowledge alarms', 'historian.connection.edit': 'set up connections',
  'historian.tag.edit': 'edit tags', 'historian.limit.sign': 'sign limits', 'historian.model.train': 'train models',
  'historian.model.approve': 'approve models', 'historian.audit.read': 'read the audit trail', 'historian.maintenance.plan': 'plan maintenance',
};
const dayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
export const short = (v: unknown, k?: string): string => {
  if (v == null) return '-';
  if (k === 'rul_days' && typeof v === 'number') return `${Number(v.toFixed(1))} ${v === 1 ? 'day' : 'days'}`;
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (k === 'permissions' && Array.isArray(v)) return v.map((x) => RIGHTS[String(x)] ?? String(x).replace(/^historian\./, '').replace(/[._]/g, ' ')).join(', ');
  if (Array.isArray(v)) {
    const words = v.map((x) => short(x));
    return words.length > 3 ? `${words.slice(0, 3).join(', ')} and ${words.length - 3} more` : words.join(', ');
  }
  if (typeof v === 'object') { const o = v as Record<string, unknown>; return String(o.name ?? o.code ?? o.tag ?? `${Object.keys(o).length} fields`); }
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return dayFmt.format(new Date(`${s}T00:00:00Z`)).replace(/\bSept\b/, 'Sep');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) && !Number.isNaN(Date.parse(s))) return when(s);
  if (k === 'priority' || k === 'kind') return s.replace(/^./, (c) => c.toUpperCase());
  return s.length > 60 ? `${s.slice(0, 57)}...` : s;
};
// The object in words: its name from the server ("TP-01 Tablet press", a person's name, a tag name) under its kind; the
// id only when the object no longer exists.
const KIND: Record<string, string> = { failure_mode: 'Failure mode', maintenance: 'Maintenance', user: 'Person' };
export const objectWords = (type: string, id: string | null, name?: string | null) =>
  name ? { kind: KIND[type] ?? label(type), name } : { kind: '', name: `${type.replace(/_/g, ' ')}${id ? ` ${id}` : ''}` };
function Obj({ type, id, name }: { type: string; id: string | null; name?: string | null }) {
  const o = objectWords(type, id, name);
  return <>{o.kind && <span className="muted small">{o.kind}<br /></span>}{o.name}</>;
}
/** Keys not shown: the master-data item id when the row also has the code (and name) it stands for. */
export const shownKeys = (keys: string[], n: Record<string, unknown>, names?: Record<string, string>) => keys.filter((k) => !(k === 'itemId' && typeof n.code === 'string')
  // internal record numbers (tag 12, signature 48, model 7) only when they have a name to show
  && !(/(^id$|Id$|_id$)/.test(k) && !['machineId', 'machine_id', 'collectorId', 'collector_id', 'itemId'].includes(k) && !Object.keys(names ?? {}).some((x) => x.startsWith(`${k}:`))));
function Change({ old, now, modeName, names }: { old: unknown; now: unknown; modeName?: string | null; names?: Record<string, string> }) {
  const o = (old && typeof old === 'object' ? old : {}) as Record<string, unknown>;
  const n = (now && typeof now === 'object' ? now : {}) as Record<string, unknown>;
  const keys = shownKeys(old ? [...new Set([...Object.keys(o), ...Object.keys(n)])].filter((k) => JSON.stringify(o[k]) !== JSON.stringify(n[k]))
    : Object.keys(n), n, names);
  if (!keys.length) return <span className="muted">-</span>;
  // A failure mode by its name from master data ("Punch and die wear (tablet press)"), not its key.
  // A machine or collector id inside the change by its name (from the server), the id only when it no longer exists.
  const val = (k: string, v: unknown) => (k === 'mode' && modeName && v === n.mode ? modeName : names?.[`${k}:${String(v)}`] ?? short(v, k));
  return <div className="diff">{keys.slice(0, 8).map((k) => <span key={k}><b>{label(k)}</b>: {old ? <>{val(k, o[k])} → {val(k, n[k])}</> : val(k, n[k])}</span>)}
    {keys.length > 8 && <span className="muted">and {keys.length - 8} more</span>}</div>;
}

/** Sign-ins of the same person close together (a page opened in several tabs, a signature's re-sign-in) as one row. */
export function groupSignIns<T extends { id: number; at: string; actor: string | null; action: string }>(rows: T[], gapMs = 10 * 60_000): (T & { times: number; first: string })[] {
  const out: (T & { times: number; first: string })[] = [];
  for (const r of rows) {
    const prev = out[out.length - 1];
    if (prev && r.action === 'login' && prev.action === 'login' && prev.actor === r.actor && Date.parse(prev.first) - Date.parse(r.at) <= gapMs) {
      prev.times++; prev.first = r.at; continue;
    }
    out.push({ ...r, times: 1, first: r.at });
  }
  return out;
}

export function Audit() {
  const [tab, setTab] = useState<'audit' | 'sig'>('audit');
  const [rows, setRows] = useState<{ id: number; at: string; actor: string | null; action: string; objectType: string; objectId: string | null; old: unknown; new: unknown; reason: string | null; modeName?: string | null; objectName?: string | null; names?: Record<string, string> }[]>([]);
  const [sigs, setSigs] = useState<{ id: number; signedAt: string; signer: string; meaning: string; objectType: string; objectId: string; objectName?: string | null; reason: string; hash: string }[]>([]);
  useEffect(() => { get<typeof rows>('/api/audit?limit=500').then(setRows); get<typeof sigs>('/api/signatures').then(setSigs); }, []);
  return (
    <>
      <h1>Audit trail</h1>
      <p className="muted small">Every change to connections, tags, limits and models, every sign-in and every signature. Insert-only: nothing here can be changed or deleted.
        Raw values are never edited; they are not listed here because they are not changed.</p>
      <div className="subtabs"><button className={tab === 'audit' ? 'on' : ''} onClick={() => setTab('audit')}>Changes</button>
        <button className={tab === 'sig' ? 'on' : ''} onClick={() => setTab('sig')}>E-signatures</button></div>
      {tab === 'audit' ? <div className="table-wrap"><table className="register"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Object</th><th>Reason</th><th>Change</th></tr></thead><tbody>
        {groupSignIns(rows).map((r) => <tr key={r.id}><td className="nowrap">{when(r.at)}{r.times > 1 && <div className="muted small">to {when(r.first)}</div>}</td><td>{r.actor ?? '-'}</td>
          <td>{actionWords(r.action)}{r.times > 1 && <span className="muted small"> ({r.times} times)</span>}</td><td><Obj type={r.objectType} id={r.objectId} name={r.objectName} /></td><td>{r.reason ?? '-'}</td>
          <td><Change old={r.old} now={r.new} modeName={r.modeName} names={r.names} /></td></tr>)}</tbody></table></div>
        : <div className="table-wrap"><table className="register"><thead><tr><th>When</th><th>Signer</th><th>Meaning</th><th>Object</th><th>Reason</th><th>Content hash</th></tr></thead><tbody>
          {sigs.map((s) => <tr key={s.id}><td className="nowrap">{when(s.signedAt)}</td><td>{s.signer}</td><td>{s.meaning}</td><td><Obj type={s.objectType} id={s.objectId} name={s.objectName} /></td><td>{s.reason}</td><td className="mono">{s.hash.slice(0, 16)}…</td></tr>)}</tbody></table></div>}
    </>
  );
}
