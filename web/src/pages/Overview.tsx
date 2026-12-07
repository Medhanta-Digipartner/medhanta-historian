import { useEffect, useState } from 'react';
import { get } from '../api.js';
import { ago, num, tagValue } from '../fmt.js';
import { byShort, stateOf, type LiveTag } from '../components/Mimic.js';
import { kindOf } from '../kind.js';

interface Machine { id: number; code: string; name: string; type: string | null; active: boolean; tags: number; alarms: number; findings: number }
interface Live { machine: Machine; tags: LiveTag[]; running?: boolean; batch: { batchNo: string; product: string } | null; findings: { id: number; title: string; severity: string }[];
  alarms: { id: number; tag: string; level: string; acked: boolean }[]; connections: { name: string; kind: string; state: string | null; lastValueAt: string | null }[] }

const KEY: Record<string, string[]> = {
  press: ['TurretSpeed', 'MainForce', 'TabletWeight', 'EjectionForce'],
  ahu: ['RoomDP', 'RoomRH', 'Particles05', 'FilterDP'],
  pump: ['VibRMS', 'BearingTemp', 'Flow', 'DischargePressure'],
};

// P-13: `running` is the server's decision (run signal, batches; the rule the alarms follow): a machine at rest is "idle".
export function machineState(type: string | null, tags: LiveTag[], code = '', running?: boolean) {
  if (!tags.some((t) => t.value != null || t.text != null)) return 'no data';   // never a value: not "running"
  const v = byShort(tags);
  if (kindOf(type, code) === 'press' && v.State) return ({ 1: 'running', 2: 'fault', 3: 'changeover', 0: 'idle' } as Record<number, string>)[v.State?.value ?? -1] ?? 'unknown';
  if (running !== undefined) return running ? 'running' : 'idle';
  const run = tags.find((t) => t.role === 'run') ?? v.FanRunning;
  return run ? ((run.value ?? 0) >= 0.5 ? 'running' : 'idle') : 'running';
}
const CHIP: Record<string, string> = { running: 'chip-ok', fault: 'chip-bad', changeover: 'chip-info', idle: '', unknown: '', 'no data': '' };

export function Overview() {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [live, setLive] = useState<Record<number, Live>>({});
  const [collectors, setCollectors] = useState<{ name: string; online: boolean; bufferRows: number | null; seenAt: string | null }[]>([]);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const ms = await get<Machine[]>('/api/machines');
        setMachines(ms);
        const ls = await Promise.all(ms.map((m) => get<Live>(`/api/machines/${m.id}/live`)));
        if (!stop) setLive(Object.fromEntries(ls.map((l) => [l.machine.id, l])));
        setCollectors(await get('/api/collectors'));
        setErr(null);
      } catch (e) { setErr((e as Error).message); }
    };
    void load();
    const t = setInterval(load, 5000);
    return () => { stop = true; clearInterval(t); };
  }, []);
  return (
    <>
      <h1>Plant</h1>
      {err && <p className="notice">{err}</p>}
      <div className="row">{collectors.map((c) => (
        <span key={c.name} className={`chip ${c.online ? 'chip-ok' : 'chip-bad'}`}>Collector {c.name}: {c.online ? 'online' : `offline (seen ${ago(c.seenAt)})`}
          {(c.bufferRows ?? 0) > 100 ? `, ${c.bufferRows} values waiting in buffer` : ''}</span>))}</div>
      <div className="machines">
        {machines.map((m) => {
          const l = live[m.id];
          const v = l ? byShort(l.tags) : {};
          const st = l ? machineState(m.type, l.tags, m.code, l.running) : 'unknown';
          const unacked = l?.alarms.filter((a) => !a.acked).length ?? 0;
          return (
            <a key={m.id} className="mcard" href={`#/machine/${m.id}`}>
              <div className="head"><span><span className="code">{m.code}</span><div className="muted small">{m.name}</div></span>
                <span className={`chip ${CHIP[st] ?? ''}`}>{st}</span></div>
              <div className="kv">{(KEY[kindOf(m.type, m.code) ?? ''] ?? Object.keys(v).slice(0, 4)).map((k) => {
                const t = v[k];
                return <div key={k}><small>{k}</small><b className={`v-${stateOf(t)}`}>{t ? tagValue(t) : '-'}</b> <span className="muted small">{t?.unit}</span></div>;
              })}</div>
              {l?.batch && <div className="small">Batch <b>{l.batch.batchNo}</b> · {l.batch.product}</div>}
              <div className="row" style={{ margin: 0 }}>
                {l?.alarms.length ? <span className={`chip ${l.alarms.some((a) => a.level === 'action') ? 'chip-bad' : 'chip-warn'}`}>{l.alarms.length} active alarm{l.alarms.length > 1 ? 's' : ''}{unacked ? ` (${unacked} not acknowledged)` : ''}</span>
                  : <span className="chip chip-ok">no active alarms</span>}
                {l?.findings.length ? <span className="chip" style={{ background: 'var(--ai-soft)', color: 'var(--ai)' }}>{l.findings.length} ML finding{l.findings.length > 1 ? 's' : ''}</span> : null}
              </div>
              {l?.findings[0] && <div className="small muted">{l.findings[0].title}</div>}
              <div className="small muted">{l?.connections.map((c) => `${c.kind.toUpperCase()} ${c.state ?? 'not seen'}, last value ${ago(c.lastValueAt)}`).join(' · ')}</div>
            </a>
          );
        })}
      </div>
      {!machines.length && <p className="muted">No machines yet. Add them in Set-up (they come from master data).</p>}
    </>
  );
}
