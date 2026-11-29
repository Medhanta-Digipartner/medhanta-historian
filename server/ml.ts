// Client for the ML worker (Python, CPU only, internal network). Models travel as JSON; the app stores them.
export interface MlClient {
  call<T = unknown>(path: string, body: unknown, timeoutMs?: number): Promise<T>;
}

export class MlOff extends Error {
  statusCode = 503;
  constructor(msg = 'The ML worker is not set up or not answering. Ask your administrator.') { super(msg); }
}

// The worker is CPU-bound: at most 2 calls at a time from this app, the others wait their turn (no pile-up that keeps
// the worker at full load for many minutes after a burst, e.g. right after models are approved).
const MAX_PARALLEL = 2;
let running = 0;
const waiting: (() => void)[] = [];
async function slot<T>(f: () => Promise<T>): Promise<T> {
  if (running >= MAX_PARALLEL) await new Promise<void>((r) => waiting.push(r));
  running++;
  try { return await f(); } finally { running--; waiting.shift()?.(); }
}
export const mlBusy = () => running >= MAX_PARALLEL;

export function httpMlClient(base: string): MlClient {
  return {
    call<T>(path: string, body: unknown, timeoutMs = 120_000): Promise<T> {
      return slot(() => callOnce<T>(base, path, body, timeoutMs));
    },
  };
}

async function callOnce<T>(base: string, path: string, body: unknown, timeoutMs: number): Promise<T> {
      let res: Response;
      try {
        res = await fetch(`${base.replace(/\/$/, '')}${path}`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        throw new MlOff();
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        let detail = text;
        try { detail = JSON.stringify((JSON.parse(text) as { detail?: unknown }).detail ?? text); } catch { /* plain text */ }
        throw Object.assign(new Error(`ML worker: ${detail.slice(0, 300)}`), { statusCode: res.status >= 500 ? 502 : 400 });
      }
      return (await res.json()) as T;
}
