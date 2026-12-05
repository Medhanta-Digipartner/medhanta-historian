import { useEffect, useState } from 'react';
import { get } from '../api.js';
import { count, dur, num, stateWord, UNSIGNED_LIMIT, when, tagLabel } from '../fmt.js';
import { serverNowMs } from '../clock.js';

interface Report { title: string; from: string; to: string; generatedAt: string; machine: { code: string; name: string } | null;
  batch?: { batchNo: string; product: string; productName?: string | null; running: boolean };
  tags: { tagId: number; name: string; unit: string; kind?: 'value' | 'counter' | 'state'; made?: number | null; n: number; avg: number | null; min: number | null; max: number | null; sd: number | null; bad: number;
    alertS: number; actionS: number; gapS: number; limits: { alertLo: number | null; alertHi: number | null; actionLo: number | null; actionHi: number | null; version: number; signed: boolean } | null }[];
  alarms: { id: number; tag: string; level: string; direction: string; limit: number; start: string; end: string | null; worst: number; ackBy: string | null; ackComment: string | null; unsignedLimit?: boolean }[];
  findings: { id: number; kind: string; severity: string; title: string; start: string }[] }

const today = () => new Date(serverNowMs() + 5.5 * 3600_000).toISOString().slice(0, 10);
const lim = (lo: number | null | undefined, hi: number | null | undefined) => (lo == null && hi == null ? '-' : `${lo == null ? '' : num(lo)} .. ${hi == null ? '' : num(hi)}`);

export function Reports({ params }: { params: URLSearchParams }) {
  const [machines, setMachines] = useState<{ id: number; code: string }[]>([]);
  const [machine, setMachine] = useState<string>(params.get('machine') ?? '');
  const [day, setDay] = useState(today());
  const batch = params.get('batch');
  const [r, setR] = useState<Report | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { get<{ id: number; code: string }[]>('/api/machines').then(setMachines); }, []);
  useEffect(() => {
    setR(null);
    (batch ? get<Report>(`/api/reports/batch/${batch}`) : get<Report>(`/api/reports/daily?day=${day}${machine ? `&machineId=${machine}` : ''}`))
      .then(setR).catch((e) => setErr(e.message));
  }, [batch, day, machine]);
  return (
    <>
      <div className="row noprint" style={{ justifyContent: 'space-between' }}>
        <h1 style={{ margin: 0 }}>Reports</h1>
        <div className="row" style={{ margin: 0 }}>
          {!batch && <><input type="date" value={day} onChange={(e) => setDay(e.target.value)} />
            <select value={machine} onChange={(e) => setMachine(e.target.value)}><option value="">All machines</option>{machines.map((m) => <option key={m.id} value={m.id}>{m.code}</option>)}</select></>}
          {batch && <a className="button" href="#/reports">Daily report</a>}
          <button className="primary" onClick={() => window.print()}>Print / PDF</button>
        </div>
      </div>
      {err && <p className="error">{err}</p>}
      {!r && !err && <p className="muted">Loading ...</p>}
      {r && <div>
        <h2 style={{ fontSize: '1.4rem' }}>{r.title}{r.machine ? ` · ${r.machine.code} ${r.machine.name}` : ''}</h2>
        <p className="muted small">Period {when(r.from)} – {when(r.to)}{r.batch?.running ? ' (batch still running)' : ''} · generated {when(r.generatedAt)} · values from the raw data (good quality only);
          time outside limits counts each value until the next one; only signed limits are used.</p>
        <div className="table-wrap"><table className="register"><thead><tr><th>Tag</th><th>Mean</th><th>Min</th><th>Max</th><th>SD</th><th>Values</th>
          <th>Limits (alert / action)</th><th>Outside alert</th><th>Outside action</th><th>Bad / no data</th></tr></thead><tbody>
          {r.tags.map((t) => <tr key={t.tagId} className={t.actionS > 0 ? 'breakdown' : ''}><td><b>{tagLabel(t.name)}</b> <span className="muted small">{t.unit}</span></td>
            {t.kind === 'counter' ? <td colSpan={4}>made in the {r.batch ? 'batch' : 'period'}: <b>{count(t.made)}</b> {t.unit}</td>
              : t.kind === 'state' ? <td colSpan={4} className="muted small">state (no mean): {t.min === t.max ? stateWord(t.min) : `${stateWord(t.min)} to ${stateWord(t.max)}`}</td>
              : <><td>{num(t.avg)}</td><td>{num(t.min)}</td><td>{num(t.max)}</td><td>{num(t.sd)}</td></>}<td>{count(t.n)}</td>
            <td className="small">{t.limits ? `${lim(t.limits.alertLo, t.limits.alertHi)} / ${lim(t.limits.actionLo, t.limits.actionHi)} (v${t.limits.version}${t.limits.signed ? '' : ', not signed'})` : '-'}</td>
            <td>{t.alertS ? dur(t.alertS) : '-'}</td><td className={t.actionS ? 'v-action' : ''}>{t.actionS ? dur(t.actionS) : '-'}</td>
            <td>{t.gapS ? dur(t.gapS) : '-'}{t.bad ? ` (${t.bad})` : ''}</td></tr>)}
        </tbody></table></div>
        <h3>Alarms ({r.alarms.length})</h3>
        {r.alarms.length ? <table className="register"><thead><tr><th>Tag</th><th>Level</th><th>From</th><th>To</th><th>Worst / limit</th><th>Acknowledged</th></tr></thead><tbody>
          {r.alarms.map((a) => <tr key={a.id}><td>{tagLabel(a.tag)}</td><td>{a.level} {a.direction}</td><td className="nowrap">{when(a.start)}</td><td className="nowrap">{a.end ? when(a.end) : 'active'}</td>
            <td>{num(a.worst)} / {num(a.limit)}{a.unsignedLimit && <div className="small v-alert">{UNSIGNED_LIMIT}</div>}</td><td className="small">{a.ackBy ? `${a.ackBy}: ${a.ackComment}` : 'not yet'}</td></tr>)}</tbody></table> : <p className="muted">None.</p>}
        <h3>ML findings ({r.findings.length})</h3>
        {r.findings.length ? <ul>{r.findings.map((f) => <li key={f.id}>{when(f.start)} · {f.kind} · {f.title}</li>)}</ul> : <p className="muted">None.</p>}
        <p className="muted small">ML findings are suggestions for a person to check; they are not GMP decisions.</p>
      </div>}
    </>
  );
}
