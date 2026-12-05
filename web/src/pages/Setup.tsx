import { useEffect, useState } from 'react';
import { get, patch, post } from '../api.js';
import { ago, num, when, tagLabel } from '../fmt.js';
import { SignDialog } from '../components/Sign.js';
import { can, type Me } from '../App.js';

interface Machine { id: number; code: string; name: string; type: string | null }
interface Collector { id: number; name: string; online: boolean; seenAt: string | null; bufferRows: number | null; version: string | null }
interface Conn { id: number; collectorId: number; name: string; kind: string; endpoint: string; machineId: number | null; active: boolean; registers: number;
  state: string | null; since: string | null; lastError: string | null; lastValueAt: string | null; detail: Record<string, unknown> | null; tags: number; lastSample: string | null }
interface Tag { id: number; name: string; connectionId: number | null; sourceRef: string | null; machineId: number | null; group: string; description: string; unit: string;
  dataType: string; kind: string; expression: string | null; scanMs: number; deadband: number; deadbandPct: boolean; rawDays: number; role: string; active: boolean;
  limitVersion: number | null; limitSignatureId: number | null; alertLo: number | null; alertHi: number | null; actionLo: number | null; actionHi: number | null; delayS: number | null;
  lastTs: string | null; lastValue: number | null; lastText: string | null; lastQuality: number | null }
interface BrowseItem { ref: string; name: string; path: string; unit: string; dataType: string; description: string; sample: unknown; tag: string | null }

const ROLES = ['', 'run', 'speed', 'good_count', 'reject_count', 'batch_id', 'product', 'state'];

export function Setup({ me }: { me: Me }) {
  const [tab, setTab] = useState<'conn' | 'tags' | 'calc' | 'assets'>('conn');
  return (
    <>
      <h1>Set-up</h1>
      <div className="subtabs">
        <button className={tab === 'conn' ? 'on' : ''} onClick={() => setTab('conn')}>Machines and connections</button>
        <button className={tab === 'tags' ? 'on' : ''} onClick={() => setTab('tags')}>Tags and limits</button>
        <button className={tab === 'calc' ? 'on' : ''} onClick={() => setTab('calc')}>Calculated tags</button>
        <button className={tab === 'assets' ? 'on' : ''} onClick={() => setTab('assets')}>Asset tree</button>
      </div>
      {tab === 'conn' && <Connections me={me} />}
      {tab === 'tags' && <Tags me={me} />}
      {tab === 'calc' && <CalcTags me={me} />}
      {tab === 'assets' && <Assets me={me} />}
    </>
  );
}

interface AssetNode { id: number; parentId: number | null; kind: string; machineId: number | null; label: string; sort: number; tags: number; machine: { code: string; name: string } | null }
const KINDS = ['site', 'area', 'line', 'machine', 'component'] as const;

function Assets({ me }: { me: Me }) {
  const [nodes, setNodes] = useState<AssetNode[]>([]);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [form, setForm] = useState<{ kind: string; parentId: string; label: string; machineId: string }>({ kind: 'site', parentId: '', label: '', machineId: '' });
  const edit = can(me, 'historian.tag.edit');
  const load = () => get<AssetNode[]>('/api/assets').then(setNodes);
  useEffect(() => { load(); get<Machine[]>('/api/machines').then(setMachines); }, []);
  const add = async () => {
    try {
      await post('/api/assets', { kind: form.kind, parentId: form.parentId ? Number(form.parentId) : null,
        label: form.label || undefined, machineId: form.kind === 'machine' && form.machineId ? Number(form.machineId) : null });
      setForm({ ...form, label: '', machineId: '' }); setErr(null); load();
    } catch (e) { setErr((e as Error).message); }
  };
  // Render the tree by walking from roots, indenting by depth.
  const byParent = new Map<number | null, AssetNode[]>();
  for (const n of nodes) { const k = n.parentId; if (!byParent.has(k)) byParent.set(k, []); byParent.get(k)!.push(n); }
  const rows: { n: AssetNode; depth: number }[] = [];
  const walk = (parent: number | null, depth: number) => { for (const n of byParent.get(parent) ?? []) { rows.push({ n, depth }); walk(n.id, depth + 1); } };
  walk(null, 0);
  return (
    <div className="split">
      <div className="card">
        <h2>Asset tree</h2>
        <p className="muted small">Site → area → line → machine → component. Machines are pulled from master data; areas and lines group them for the plant view and the "by area" alarm analytics.</p>
        {!rows.length && <p className="muted">No nodes yet. Add a site, then areas, lines and machines.</p>}
        <table className="register"><tbody>
          {rows.map(({ n, depth }) => <tr key={n.id}>
            <td style={{ paddingLeft: depth * 18 }}><span className="muted small">{n.kind}</span> {n.machine ? `${n.machine.code} ${n.machine.name}` : n.label}</td>
            <td className="muted small">{n.tags ? `${n.tags} tags` : ''}</td>
          </tr>)}
        </tbody></table>
      </div>
      {edit && <div className="card">
        <h2>Add node</h2>
        {err && <p className="error">{err}</p>}
        <label>Kind<select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>{KINDS.map((k) => <option key={k}>{k}</option>)}</select></label>
        <label>Parent<select value={form.parentId} onChange={(e) => setForm({ ...form, parentId: e.target.value })}>
          <option value="">(top level)</option>{nodes.map((n) => <option key={n.id} value={n.id}>{'— '.repeat(0)}{n.kind}: {n.machine ? n.machine.code : n.label}</option>)}</select></label>
        {form.kind === 'machine'
          ? <label>Machine<select value={form.machineId} onChange={(e) => setForm({ ...form, machineId: e.target.value })}>
              <option value="">Pick…</option>{machines.map((m) => <option key={m.id} value={m.id}>{m.code} {m.name}</option>)}</select></label>
          : <label>Label<input value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder="e.g. Compression" /></label>}
        <button className="primary" onClick={add} disabled={form.kind !== 'machine' && !form.label}>Add</button>
      </div>}
    </div>
  );
}

function Connections({ me }: { me: Me }) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [equipment, setEquipment] = useState<{ itemId: string; code: string; name: string; type: string | null; used: boolean }[]>([]);
  const [collectors, setCollectors] = useState<Collector[]>([]);
  const [conns, setConns] = useState<Conn[]>([]);
  const [newKey, setNewKey] = useState<{ name: string; key: string } | null>(null);
  const [add, setAdd] = useState(false);
  const [browse, setBrowse] = useState<Conn | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const edit = can(me, 'historian.connection.edit');
  const load = async () => {
    setMachines(await get('/api/machines'));
    setCollectors(await get('/api/collectors'));
    setConns(await get('/api/connections'));
    if (edit) setEquipment(await get('/api/master/equipment').catch(() => []) as typeof equipment);
  };
  useEffect(() => { void load(); const t = setInterval(load, 10000); return () => clearInterval(t); }, []);
  const act = (f: () => Promise<unknown>) => f().then(load).catch((e) => setErr((e as Error).message));
  return (
    <>
      {err && <p className="error">{err}</p>}
      <div className="grid2">
        <div className="card"><h2>Machines</h2>
          <p className="muted small">Machines come from Medhanta master data (equipment, by master id). Names are shown live from there.</p>
          {machines.map((m) => <div key={m.id}><b>{m.code}</b> {m.name} <span className="muted small">{m.type}</span></div>)}
          {edit && equipment.filter((e) => !e.used).length > 0 && <div className="row"><select id="eq" defaultValue="">
            <option value="">Add a machine from master data ...</option>{equipment.filter((e) => !e.used).map((e) => <option key={e.itemId} value={e.itemId}>{e.code} {e.name}</option>)}</select>
            <button onClick={() => { const v = (document.getElementById('eq') as HTMLSelectElement).value; if (v) act(() => post('/api/machines', { itemId: v })); }}>Add</button></div>}
        </div>
        <div className="card"><h2>Collectors</h2>
          <p className="muted small">A collector runs near the machines, reads them (never writes) and keeps a disk buffer, so a network drop loses nothing.</p>
          {collectors.map((c) => <div key={c.id}><span className={`chip ${c.online ? 'chip-ok' : 'chip-bad'}`}>{c.name}</span> <span className="small muted">
            {c.online ? 'online' : 'offline'} · seen {ago(c.seenAt)} · buffer {c.bufferRows ?? 0} values · v{c.version ?? '?'}</span></div>)}
          {edit && <div className="row"><input id="cname" placeholder="name, e.g. edge-2" /><button onClick={() => {
            const n = (document.getElementById('cname') as HTMLInputElement).value;
            post<{ name: string; key: string }>('/api/collectors', { name: n }).then((r) => { setNewKey(r); void load(); }).catch((e) => setErr(e.message)); }}>Register collector</button></div>}
          {newKey && <div className="notice small">Key for <b>{newKey.name}</b> (shown once, keep it in the collector's key file):<div className="mono">{newKey.key}</div></div>}
        </div>
      </div>
      <div className="row" style={{ justifyContent: 'space-between' }}><h2>Connections</h2>{edit && <button className="primary" onClick={() => setAdd(true)}>Add connection</button>}</div>
      <div className="table-wrap"><table><thead><tr><th>Connection</th><th>Machine</th><th>Health</th><th>Tags</th><th></th></tr></thead><tbody>
        {conns.map((c) => <tr key={c.id}>
          <td><b>{c.name}</b><div className="muted small">{c.kind.toUpperCase()} · {c.endpoint}{c.kind === 'modbus' ? ` · ${c.registers} registers` : ''}</div></td>
          <td>{machines.find((m) => m.id === c.machineId)?.code ?? '-'}</td>
          <td><span className={`chip ${c.state === 'connected' ? 'chip-ok' : c.state === 'error' ? 'chip-bad' : 'chip-warn'}`}>{c.state ?? 'not seen yet'}</span>
            <div className="small muted">since {when(c.since)} · last value {ago(c.lastValueAt)}</div>
            {c.lastError && c.state !== 'connected' && <div className="error small">{c.lastError}</div>}
            {c.detail && Object.keys(c.detail).length > 0 && <div className="small muted">{Object.entries(c.detail).map(([k, v]) => `${k}: ${String(v)}`).join(' · ')}</div>}</td>
          <td>{c.tags}</td>
          <td className="actions-cell">{(edit || can(me, 'historian.tag.edit')) && <button onClick={() => setBrowse(c)}>Browse and add tags</button>}</td></tr>)}
      </tbody></table></div>
      {add && <AddConnection machines={machines} collectors={collectors} onClose={() => setAdd(false)} onDone={() => { setAdd(false); void load(); }} />}
      {browse && <Browse conn={browse} onClose={() => { setBrowse(null); void load(); }} />}
    </>
  );
}

function AddConnection({ machines, collectors, onClose, onDone }: { machines: Machine[]; collectors: Collector[]; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ kind: 'opcua', name: '', endpoint: 'opc.tcp://', collectorId: collectors[0]?.id ?? 0, machineId: machines[0]?.id ?? null as number | null,
    csv: '', unit: 1, poll: 2000, heartbeat: '', topic: 'spBv1.0/#', format: 'sparkplug' });
  const [err, setErr] = useState<string | null>(null);
  const set = (k: string, v: unknown) => setF((x) => ({ ...x, [k]: v }));
  const save = async () => {
    const settings = f.kind === 'modbus' ? { register_csv: f.csv, unit: f.unit, poll_ms: f.poll, ...(f.heartbeat ? { heartbeat: f.heartbeat } : {}) }
      : f.kind === 'mqtt' ? { topic: f.topic, format: f.format } : { publish_ms: 1000 };
    try { await post('/api/connections', { collectorId: f.collectorId, name: f.name, kind: f.kind, endpoint: f.endpoint, machineId: f.machineId, settings }); onDone(); }
    catch (e) { setErr((e as Error).message); }
  };
  return <div className="overlay" onClick={onClose}><div className="card dialog wide" onClick={(e) => e.stopPropagation()}>
    <h2>Add connection</h2>
    <div className="pill-row">{[['opcua', 'OPC UA'], ['modbus', 'Modbus TCP'], ['mqtt', 'MQTT / Sparkplug B']].map(([k, l]) =>
      <button key={k} className={f.kind === k ? 'on' : ''} onClick={() => setF((x) => ({ ...x, kind: k!, endpoint: k === 'opcua' ? 'opc.tcp://' : '' }))}>{l}</button>)}</div>
    <label>Name<input value={f.name} onChange={(e) => set('name', e.target.value)} /></label>
    <label>Address<input value={f.endpoint} onChange={(e) => set('endpoint', e.target.value)} placeholder={f.kind === 'opcua' ? 'opc.tcp://host:4840/path' : 'host:port'} /></label>
    <div className="grid2"><label>Collector<select value={f.collectorId} onChange={(e) => set('collectorId', Number(e.target.value))}>{collectors.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
      <label>Machine<select value={f.machineId ?? ''} onChange={(e) => set('machineId', e.target.value ? Number(e.target.value) : null)}><option value="">none</option>{machines.map((m) => <option key={m.id} value={m.id}>{m.code}</option>)}</select></label></div>
    {f.kind === 'modbus' && <>
      <label>Register map (CSV from the PLC documentation: address,name,type,scale,unit,function,description)
        <input type="file" accept=".csv,text/csv" onChange={(e) => { const file = e.target.files?.[0]; if (file) void file.text().then((t) => set('csv', t)); }} /></label>
      <textarea value={f.csv} onChange={(e) => set('csv', e.target.value)} placeholder="address,name,type,scale,unit,function,description" />
      <div className="grid2"><label>Unit id<input type="number" value={f.unit} onChange={(e) => set('unit', Number(e.target.value))} /></label>
        <label>Poll every (ms)<input type="number" value={f.poll} onChange={(e) => set('poll', Number(e.target.value))} /></label></div>
      <label>Heartbeat register (optional: values are marked uncertain when it stops counting)<input value={f.heartbeat} onChange={(e) => set('heartbeat', e.target.value)} /></label>
      <p className="muted small">Only read functions (3 and 4) are allowed: the historian never writes to a PLC.</p></>}
    {f.kind === 'mqtt' && <div className="grid2"><label>Topic filter<input value={f.topic} onChange={(e) => set('topic', e.target.value)} /></label>
      <label>Payload<select value={f.format} onChange={(e) => set('format', e.target.value)}><option value="sparkplug">Sparkplug B</option><option value="json">JSON / number</option></select></label></div>}
    {err && <p className="error">{err}</p>}
    <div className="actions"><button onClick={onClose}>Cancel</button><button className="primary" onClick={save}>Save</button></div>
  </div></div>;
}

function Browse({ conn, onClose }: { conn: Conn; onClose: () => void }) {
  const [items, setItems] = useState<BrowseItem[] | null>(null);
  const [msg, setMsg] = useState('Asking the collector to browse the machine ...');
  const [sel, setSel] = useState<string[]>([]);
  const [scan, setScan] = useState(5000);
  const [group, setGroup] = useState('');
  useEffect(() => {
    let stop = false;
    void (async () => {
      try {
        const { jobId } = await post<{ jobId: number }>(`/api/connections/${conn.id}/browse`);
        for (let i = 0; i < 60 && !stop; i++) {
          await new Promise((r) => setTimeout(r, 2000));
          const b = await get<{ done: boolean; error?: string; items?: BrowseItem[]; problems?: string[] }>(`/api/browse/${jobId}`);
          if (b.problems?.length) setMsg(b.problems.join(' '));
          if (b.done) {
            if (b.error) setMsg(`Browse failed: ${b.error}`);
            else { setItems(b.items ?? []); setMsg(b.items?.length ? '' : conn.kind === 'mqtt' ? 'No metrics seen yet. Sparkplug devices announce their metrics at birth; wait a few minutes and browse again.' : 'Nothing found.'); }
            return;
          }
        }
      } catch (e) { setMsg((e as Error).message); }
    })();
    return () => { stop = true; };
  }, [conn.id]);
  const add = async () => {
    const pick = (items ?? []).filter((i) => sel.includes(i.ref));
    try {
      const r = await post<{ created: number }>('/api/tags/import', { connectionId: conn.id, scanMs: scan, group, items: pick.map((i) => ({ ref: i.ref, name: i.name, unit: i.unit, dataType: i.dataType, description: i.description })) });
      setMsg(`${r.created} tags added. Values start within a few seconds.`); setSel([]);
      setItems((x) => x?.map((i) => (pick.includes(i) ? { ...i, tag: 'new' } : i)) ?? null);
    } catch (e) { setMsg((e as Error).message); }
  };
  return <div className="overlay" onClick={onClose}><div className="card dialog wider" onClick={(e) => e.stopPropagation()}>
    <h2>Browse {conn.name}</h2>
    {msg && <p className="notice small">{msg}</p>}
    {items && items.length > 0 && <>
      <div className="row"><button onClick={() => setSel(items.filter((i) => !i.tag).map((i) => i.ref))}>Select all new</button>
        <label>Scan every (ms)<input type="number" value={scan} onChange={(e) => setScan(Number(e.target.value))} /></label>
        <label>Group<input value={group} onChange={(e) => setGroup(e.target.value)} placeholder="optional" /></label></div>
      <div className="table-wrap" style={{ maxHeight: 420, overflow: 'auto' }}><table className="register"><thead><tr><th></th><th>Name</th><th>Path / address</th><th>Unit</th><th>Type</th><th>Value now</th><th>Tag</th></tr></thead><tbody>
        {items.map((i) => <tr key={i.ref}><td>{!i.tag && <input type="checkbox" checked={sel.includes(i.ref)} onChange={() => setSel((s) => (s.includes(i.ref) ? s.filter((x) => x !== i.ref) : [...s, i.ref]))} />}</td>
          <td><b>{i.name}</b><div className="muted small">{i.description}</div></td><td className="mono">{i.path || i.ref}</td><td>{i.unit}</td><td>{i.dataType}</td>
          <td>{typeof i.sample === 'number' ? num(i.sample) : String(i.sample ?? '')}</td><td className="small">{i.tag ?? '-'}</td></tr>)}</tbody></table></div></>}
    <div className="actions"><button onClick={onClose}>Close</button><button className="primary" disabled={!sel.length} onClick={add}>Add {sel.length} tags</button></div>
  </div></div>;
}

function Tags({ me }: { me: Me }) {
  const [tags, setTags] = useState<Tag[]>([]);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [filter, setFilter] = useState('');
  const [editTag, setEditTag] = useState<Tag | null>(null);
  const [limTag, setLimTag] = useState<Tag | null>(null);
  const load = () => Promise.all([get<Tag[]>('/api/tags').then(setTags), get<Machine[]>('/api/machines').then(setMachines)]);
  useEffect(() => { void load(); }, []);
  const shown = tags.filter((t) => !filter || t.name.toLowerCase().includes(filter.toLowerCase()));
  const lim = (lo: number | null, hi: number | null) => (lo == null && hi == null ? '' : `${lo ?? ''} .. ${hi ?? ''}`);
  return (
    <>
      <input className="search" placeholder="Filter tags" value={filter} onChange={(e) => setFilter(e.target.value)} />
      <div className="table-wrap"><table className="register"><thead><tr><th>Tag</th><th>Machine</th><th>Last value</th><th>Scan / deadband</th><th>Role</th><th>Limits (alert / action)</th><th>Raw kept</th><th></th></tr></thead><tbody>
        {shown.map((t) => <tr key={t.id} className={t.active ? '' : 'superseded'}>
          <td><b>{tagLabel(t.name)}</b>{t.kind === 'calc' && <span className="chip chip-info" style={{ marginLeft: 6 }}>calc</span>}<div className="muted small">{t.description} {t.unit && `(${t.unit})`}</div>
            <div className="mono muted">{t.kind === 'calc' ? t.expression : t.sourceRef}</div></td>
          <td className="nowrap">{machines.find((m) => m.id === t.machineId)?.code ?? '-'}</td>
          <td className="small">{t.lastText ?? num(t.lastValue)} {t.lastQuality === 2 ? <span className="chip chip-bad">bad</span> : t.lastQuality === 1 ? <span className="chip chip-warn">uncertain</span> : null}
            <div className="muted">{ago(t.lastTs)}</div></td>
          <td className="small">{t.scanMs / 1000} s / {t.deadband ? `${t.deadband}${t.deadbandPct ? ' %' : ''}` : 'any change'}</td>
          <td className="small">{t.role || '-'}</td>
          <td className="small">{t.limitVersion ? <>{lim(t.alertLo, t.alertHi) || '-'} / {lim(t.actionLo, t.actionHi) || '-'}<div className="muted">v{t.limitVersion}, {t.limitSignatureId ? 'signed' : <span className="v-alert">not signed, not used for alarms</span>}{t.delayS ? `, delay ${t.delayS}s` : ''}</div></> : '-'}</td>
          <td className="small">{t.rawDays} d</td>
          <td className="actions-cell">{can(me, 'historian.tag.edit') && <button onClick={() => setEditTag(t)}>Edit</button>}
            {can(me, 'historian.limit.sign') && t.dataType === 'number' && <button onClick={() => setLimTag(t)}>Limits</button>}
            <a className="button" href={`#/trends?tags=${t.id}&range=24h`}>Trend</a></td></tr>)}
      </tbody></table></div>
      {editTag && <EditTag tag={editTag} machines={machines} onClose={() => setEditTag(null)} onDone={() => { setEditTag(null); void load(); }} />}
      {limTag && <Limits tag={limTag} onClose={() => setLimTag(null)} />}
    </>
  );
}

function EditTag({ tag, machines, onClose, onDone }: { tag: Tag; machines: Machine[]; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ description: tag.description, unit: tag.unit, group: tag.group, scanMs: tag.scanMs, deadband: tag.deadband, deadbandPct: tag.deadbandPct,
    rawDays: tag.rawDays, role: tag.role, active: tag.active, machineId: tag.machineId, expression: tag.expression ?? '', reason: '' });
  const [err, setErr] = useState<string | null>(null);
  const set = (k: string, v: unknown) => setF((x) => ({ ...x, [k]: v }));
  const save = async () => {
    const { expression, ...rest } = f;
    try { await patch(`/api/tags/${tag.id}`, { ...rest, ...(tag.kind === 'calc' ? { expression } : {}) }); onDone(); } catch (e) { setErr((e as Error).message); }
  };
  return <div className="overlay" onClick={onClose}><div className="card dialog wide" onClick={(e) => e.stopPropagation()}>
    <h2>{tagLabel(tag.name)}</h2>
    <div className="grid2"><label>Description<input value={f.description} onChange={(e) => set('description', e.target.value)} /></label>
      <label>Unit<input value={f.unit} onChange={(e) => set('unit', e.target.value)} /></label>
      <label>Machine<select value={f.machineId ?? ''} onChange={(e) => set('machineId', e.target.value ? Number(e.target.value) : null)}><option value="">none</option>{machines.map((m) => <option key={m.id} value={m.id}>{m.code}</option>)}</select></label>
      <label>Group<input value={f.group} onChange={(e) => set('group', e.target.value)} /></label>
      <label>Scan every (ms)<input type="number" value={f.scanMs} onChange={(e) => set('scanMs', Number(e.target.value))} /></label>
      <label>Deadband (store only changes bigger than this)<input type="number" value={f.deadband} onChange={(e) => set('deadband', Number(e.target.value))} /></label>
      <label className="check"><input type="checkbox" checked={f.deadbandPct} onChange={(e) => set('deadbandPct', e.target.checked)} />deadband in % of value</label>
      <label>Keep raw values (days; summaries are kept longer)<input type="number" value={f.rawDays} onChange={(e) => set('rawDays', Number(e.target.value))} /></label>
      <label>Role (for batches and machine state)<select value={f.role} onChange={(e) => set('role', e.target.value)}>{ROLES.map((r) => <option key={r} value={r}>{r || 'none'}</option>)}</select></label>
      <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => set('active', e.target.checked)} />active (collect values)</label></div>
    {tag.kind === 'calc' && <label>Expression<input value={f.expression} onChange={(e) => set('expression', e.target.value)} /></label>}
    <label>Reason for the change (kept in the audit trail)<input value={f.reason} onChange={(e) => set('reason', e.target.value)} /></label>
    {err && <p className="error">{err}</p>}
    <div className="actions"><button onClick={onClose}>Cancel</button><button className="primary" disabled={f.reason.trim().length < 3} onClick={save}>Save</button></div>
  </div></div>;
}

function Limits({ tag, onClose }: { tag: Tag; onClose: () => void }) {
  const toS = (v: number | null) => (v == null ? '' : String(v));
  const [f, setF] = useState({ alertLo: toS(tag.alertLo), alertHi: toS(tag.alertHi), actionLo: toS(tag.actionLo), actionHi: toS(tag.actionHi), delayS: String(tag.delayS ?? 60) });
  const [ready, setReady] = useState(false);
  const n = (s: string) => (s.trim() === '' ? null : Number(s));
  const payload = { tagId: tag.id, alertLo: n(f.alertLo), alertHi: n(f.alertHi), actionLo: n(f.actionLo), actionHi: n(f.actionHi), delayS: Number(f.delayS) || 0 };
  if (ready) return <SignDialog action="limits.set" payload={payload}
    title={`Limits for ${tagLabel(tag.name)}: action ${f.actionLo || '-'} .. ${f.actionHi || '-'}, alert ${f.alertLo || '-'} .. ${f.alertHi || '-'} ${tag.unit}, delay ${payload.delayS} s`} onClose={onClose} />;
  return <div className="overlay" onClick={onClose}><div className="card dialog" onClick={(e) => e.stopPropagation()}>
    <h2>Limits: {tagLabel(tag.name)}</h2>
    <p className="muted small">Alert limits sit inside action limits. A breach must last the delay before an alarm opens (no chatter). Each change is a new signed version.</p>
    <div className="grid2" style={{ gridTemplateColumns: '1fr 1fr' }}>
      {(['actionLo', 'alertLo', 'alertHi', 'actionHi'] as const).map((k) => <label key={k}>{({ actionLo: 'Action low', alertLo: 'Alert low', alertHi: 'Alert high', actionHi: 'Action high' })[k]}
        <input value={f[k]} onChange={(e) => setF((x) => ({ ...x, [k]: e.target.value }))} placeholder="none" /></label>)}
      <label>Delay (s)<input value={f.delayS} onChange={(e) => setF((x) => ({ ...x, delayS: e.target.value }))} /></label></div>
    <div className="actions"><button onClick={onClose}>Cancel</button><button className="primary" onClick={() => setReady(true)}>Next: sign</button></div>
  </div></div>;
}

function CalcTags({ me }: { me: Me }) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [f, setF] = useState({ name: '', expression: '', unit: '', description: '', machineId: null as number | null, scanMs: 10000 });
  const [check, setCheck] = useState<{ ok: boolean; uses?: string[]; problems?: string[] } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const load = () => Promise.all([get<Machine[]>('/api/machines').then(setMachines), get<Tag[]>('/api/tags').then(setTags)]);
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (!f.expression.trim()) { setCheck(null); return; }
    const t = setTimeout(() => post<typeof check>('/api/tags/check-expression', { expression: f.expression }).then(setCheck).catch(() => {}), 400);
    return () => clearTimeout(t);
  }, [f.expression]);
  const save = async () => {
    try { await post('/api/tags/calc', f); setMsg(`${f.name} created; values start within a few seconds.`); setF({ ...f, name: '', expression: '' }); void load(); }
    catch (e) { setMsg((e as Error).message); }
  };
  const calcs = tags.filter((t) => t.kind === 'calc');
  return (
    <div className="grid2">
      <div className="card"><h2>New calculated tag</h2>
        <p className="muted small">Write a formula over other tags in [brackets]. Operators + - * / ^ and comparisons; functions abs sqrt exp ln log10 round min max if clamp;
          over a time window: avg([tag], minutes), wmin, wmax, stddev, rate (change per minute), total (integral per hour, e.g. m³/h to m³).
          The result keeps the worst quality of its inputs. Formulas are parsed safely, never run as code.</p>
        {can(me, 'historian.tag.edit') ? <>
          <label>Name<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. AHU-03.SupplyHeatLoad" /></label>
          <label>Formula<textarea value={f.expression} onChange={(e) => setF({ ...f, expression: e.target.value })} placeholder="([PUMP-07.DischargePressure] - [PUMP-07.SuctionPressure]) * 100" /></label>
          {check && (check.ok ? <p className="small v-ok">OK, uses {check.uses?.join(', ')}</p> : <p className="error small">{check.problems?.join(' ')}</p>)}
          <div className="grid2"><label>Unit<input value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value })} /></label>
            <label>Machine<select value={f.machineId ?? ''} onChange={(e) => setF({ ...f, machineId: e.target.value ? Number(e.target.value) : null })}><option value="">none</option>{machines.map((m) => <option key={m.id} value={m.id}>{m.code}</option>)}</select></label>
            <label>Every (ms)<input type="number" value={f.scanMs} onChange={(e) => setF({ ...f, scanMs: Number(e.target.value) })} /></label>
            <label>Description<input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label></div>
          {msg && <p className="notice small">{msg}</p>}
          <div><button className="primary" disabled={!check?.ok || !f.name} onClick={save}>Create</button></div></> : <p className="muted">You cannot add tags.</p>}
        <h3>Tags you can use</h3><div className="tagpick" style={{ maxHeight: 200 }}>{tags.filter((t) => t.kind === 'source' && t.dataType !== 'text').map((t) =>
          <div key={t.id} className="small" style={{ cursor: 'pointer' }} onClick={() => setF((x) => ({ ...x, expression: `${x.expression}[${t.name}]` }))}>[{t.name}] <span className="muted">{t.unit}</span></div>)}</div>
      </div>
      <div className="card"><h2>Calculated tags</h2>
        {calcs.map((t) => <div key={t.id}><b>{t.name}</b> = <span className="mono">{t.expression}</span><div className="small muted">now {num(t.lastValue)} {t.unit} · {ago(t.lastTs)}</div></div>)}
        {!calcs.length && <p className="muted">None yet.</p>}
      </div>
    </div>
  );
}
