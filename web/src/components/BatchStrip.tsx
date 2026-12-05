import { useEffect, useState } from 'react';
import { get } from '../api.js';
import { time, when } from '../fmt.js';
import { serverNowMs } from '../clock.js';
import { editionName } from '../../../shared/editions.js';

// C1: the batches (and steps) that ran on the trend's machines in the window. Click one to zoom to it.
interface Ctx { batches: { id: number; batchNo: string; product: string; source: string; edition?: string | null; start: string; end: string | null }[];
  steps: { batchId: number; step: string; stepName: string; start: string; end: string | null }[] }

export function BatchStrip({ machines, from, to, onPick }: { machines: { id: number; code: string }[]; from: number; to: number; onPick?: (a: number, b: number) => void }) {
  const [ctx, setCtx] = useState<{ code: string; c: Ctx }[]>([]);
  const key = `${machines.map((m) => m.id).join(',')}|${Math.round(from / 60)}|${Math.round(to / 60)}`;
  useEffect(() => {
    if (!machines.length) { setCtx([]); return; }
    Promise.all(machines.slice(0, 3).map((m) => get<Ctx>(`/api/context?machineId=${m.id}&from=${new Date(from * 1000).toISOString()}&to=${new Date(to * 1000).toISOString()}`)
      .then((c) => ({ code: m.code, c })))).then(setCtx).catch(() => setCtx([]));
  }, [key]);
  const any = ctx.some((x) => x.c.batches.length);
  if (!any) return null;
  return <div className="batchstrip small">{ctx.filter((x) => x.c.batches.length).map((x) => <div key={x.code}><b>{x.code}</b>{' '}
    {x.c.batches.slice(0, 20).map((b) => {
      const steps = x.c.steps.filter((s) => s.batchId === b.id).map((s) => s.stepName || s.step).filter(Boolean);
      return <button key={b.id} className="chip chip-info" title={`${b.source === 'truebatch' ? `from ${editionName(b.edition)}` : "from the machine's batch-id tag"}; ${when(b.start)} – ${b.end ? when(b.end) : 'running'}${steps.length ? `; ${steps.join(', ')}` : ''}`}
        onClick={() => onPick?.(new Date(b.start).getTime() / 1000, b.end ? new Date(b.end).getTime() / 1000 : serverNowMs() / 1000)}>
        {b.batchNo}{b.source === 'truebatch' && b.edition ? ` · ${editionName(b.edition)}` : ''}{b.product ? ` · ${b.product}` : ''} · {time(b.start).slice(0, 5)}–{b.end ? time(b.end).slice(0, 5) : 'now'}{steps.length ? ` · ${[...new Set(steps)].join(', ')}` : ''}</button>;
    })}</div>)}</div>;
}
