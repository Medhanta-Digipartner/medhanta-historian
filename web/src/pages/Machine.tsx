import { useEffect, useState } from 'react';
import { get } from '../api.js';
import { ago, dur, num, tagValue, when, short, tagLabel } from '../fmt.js';
import { Spark } from '../components/Chart.js';
import { Mimic, stateOf, type LiveTag } from '../components/Mimic.js';
import type { Me } from '../App.js';
import { machineState } from './Overview.js';
import { RecBox, type Rec } from '../components/Rec.js';
import { TopTags } from './Ml.js';
import { can } from '../App.js';
import { QrLabel } from '../components/Qr.js';
import { SoftPanel } from '../components/Soft.js';
import { serverNowMs } from '../clock.js';

interface Live {
  machine: { id: number; itemId: string; code: string; name: string; type: string | null };
  tags: LiveTag[];
  running?: boolean;
  batch: { id: number; batchNo: string; product: string; productText?: string; start: string } | null;
  findings: { id: number; kind: string; severity: string; title: string; start: string; last: string; detail: Record<string, unknown> }[];
  alarms: { id: number; tag: string; level: string; direction: string; limit: number; start: string; worst: number; acked: boolean }[];
  connections: { name: string; kind: string; state: string | null; lastValueAt: string | null; lastError: string | null }[];
}

export function MachinePage({ id, me }: { id: number; me: Me }) {
  const [l, setL] = useState<Live | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [imp, setImp] = useState<{ tag: string; reason: string; score: number }[]>([]);
  const [recs, setRecs] = useState<Rec[]>([]);
  const [qr, setQr] = useState(false);
  const [ctx, setCtx] = useState<{ steps: { stepName: string; step: string; end: string | null }[]; running?: { step_title: string | null; expected_finish_at: string | null } | null } | null>(null);
  const batchId = l?.batch?.id;
  useEffect(() => { setCtx(null); if (batchId) get<typeof ctx>(`/api/batches/${batchId}/context`).then(setCtx).catch(() => {}); }, [batchId]);
  const loadRecs = () => get<Rec[]>(`/api/maintenance?machineId=${id}`).then(setRecs).catch(() => {});
  useEffect(() => {
    const load = () => get<Live>(`/api/machines/${id}/live`).then((x) => { setL(x); setErr(null); }).catch((e) => setErr(e.message));
    load();
    const t = setInterval(load, 2000);
    void loadRecs();
    get<{ machineId: number; kind: string; importance: { tags: { tag: string; reason: string; score: number }[] } | null }[]>(`/api/models?machineId=${id}`)
      .then((ms) => setImp(ms.find((m) => m.kind === 'importance')?.importance?.tags ?? [])).catch(() => {});
    return () => clearInterval(t);
  }, [id]);
  if (err) return <p className="notice">{err}</p>;
  if (!l) return <p className="muted">Loading ...</p>;
  const st = machineState(l.machine.type, l.tags, l.machine.code, l.running);
  const openTrend = (t: LiveTag) => { window.location.hash = `/trends?tags=${t.id}&range=6h`; };
  const numeric = l.tags.filter((t) => t.text == null || t.value != null);
  return (
    <>
      <div className="row" style={{ alignItems: 'baseline', justifyContent: 'space-between' }}>
        <h1 style={{ margin: 0 }}>{l.machine.code} <span className="muted" style={{ fontWeight: 400, fontSize: '1.1rem' }}>{l.machine.name}</span></h1>
        <div className="row" style={{ margin: 0 }}>
          <a className="button" href={`#/trends?tags=${l.tags.filter((t) => t.kind === 'source' && !t.role).slice(0, 4).map((t) => t.id).join(',')}&range=24h`}>Trends</a>
          <a className="button" href={`#/readings?machine=${id}`}>Readings table</a>
          <a className="button" href={`#/ml?machine=${id}`}>ML insights</a>
          <a className="button" href={`#/reports?machine=${id}`}>Report</a>
          <button onClick={() => setQr(true)}>Label (QR)</button>
        </div>
      </div>
      <div className="split">
        <div>
          <Mimic type={l.machine.type} code={l.machine.code} tags={l.tags} title={l.machine.name} onPick={openTrend} batch={l.batch} state={st} />
          <p className="muted small">Live, every 2 s. Click a value to open its trend. Green: inside limits · amber: past alert limit · red: past action limit · grey: bad or no new value.</p>
        </div>
        <div>
          <div className="card">
            <h2>Now</h2>
            <div className="row" style={{ margin: 0 }}><span className={`chip ${st === 'running' ? 'chip-ok' : st === 'fault' ? 'chip-bad' : st === 'no data' || st === 'idle' ? '' : 'chip-warn'}`}>{st}</span>
              {l.batch && <span className="chip chip-info wrap">Batch {l.batch.batchNo} · {l.batch.productText || l.batch.product} · {dur((serverNowMs() - new Date(l.batch.start).getTime()) / 1000)}</span>}</div>
            {(() => { const s = ctx?.steps.filter((x) => !x.end).pop(); return s || ctx?.running ? <div className="small">{s ? <>Step: <b>{s.stepName || s.step}</b></> : null}
              {ctx?.running?.expected_finish_at ? ` · expected finish ${when(ctx.running.expected_finish_at)} (Operations)` : ''}</div> : null; })()}
            {l.connections.map((c) => <div key={c.name} className="small"><b>{c.name}</b> ({c.kind.toUpperCase()}): {c.state ?? 'not seen'} · last value {ago(c.lastValueAt)}
              {c.lastError && c.state !== 'connected' ? <div className="error small">{c.lastError}</div> : null}</div>)}
          </div>
          <SoftPanel machineId={id} product={l.batch?.product} />
          {recs.length > 0 && <div className="card"><h2>Maintenance recommended</h2>
            {recs.map((r) => <RecBox key={r.id} rec={r} canPlan={can(me, 'historian.maintenance.plan')} onChange={() => void loadRecs()} compact />)}</div>}
          <div className="card">
            <h2>Active alarms</h2>
            {!l.alarms.length && <p className="muted small">None.</p>}
            {l.alarms.map((a) => <div key={a.id} className={`finding ${a.level === 'action' ? 'alarm' : 'warning'}`}>
              <b>{tagLabel(a.tag)}</b><span className="small">{a.level} {a.direction === 'hi' ? 'high' : 'low'}: worst {num(a.worst)} (limit {num(a.limit)}) since {when(a.start)}</span>
              {!a.acked && <a className="small" href="#/alarms">Acknowledge</a>}</div>)}
          </div>
          <div className="card">
            <h2>ML findings</h2>
            {!l.findings.length && <p className="muted small">Nothing unusual found.</p>}
            {l.findings.map((f) => <div key={f.id} className={`finding ${f.severity}`}><b className="small">{f.title}</b><span className="small muted">{f.kind} · {when(f.start)} – {when(f.last)}</span><TopTags detail={f.detail} /></div>)}
          </div>
          {imp.length > 0 && <div className="card">
            <h2>Tags that matter here</h2>
            {imp.slice(0, 6).map((t) => <div key={t.tag} className="small"><b>{tagLabel(t.tag)}</b><div className="bar-h"><i style={{ width: `${Math.round(t.score * 100)}%` }} /></div><span className="muted">{t.reason}</span></div>)}
          </div>}
        </div>
      </div>
      {qr && <QrLabel itemId={l.machine.itemId} code={l.machine.code} name={l.machine.name} onClose={() => setQr(false)} />}
      <h2 style={{ margin: '22px 0 10px' }}>All tags</h2>
      <div className="tiles2">
        {numeric.map((t) => {
          const s = stateOf(t);
          return (
            <div key={t.id} className={`ltile ${s}`} onClick={() => openTrend(t)} title={t.description}>
              <span className="nm">{short(t.name)}{t.kind === 'calc' ? ' (calc)' : ''}</span>
              <span className={`val v-${s}`}>{t.text != null && t.value == null ? t.text || '-' : tagValue(t)} <span className="muted small">{t.dataType === 'bool' ? '' : t.unit}</span></span>
              <Spark points={t.spark} color={s === 'action' ? '#c0352b' : s === 'alert' ? '#b7791f' : '#e8500f'} w={160} />
              <span className="muted" style={{ fontSize: '.72rem' }}>{t.quality === 2 ? 'bad quality' : t.quality === 1 ? 'uncertain' : `last change ${dur(t.ageS)} ago`}</span>
            </div>
          );
        })}
      </div>
    </>
  );
}
