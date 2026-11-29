// Client for the ML worker (Python, CPU only, internal network). Models travel as JSON; the app stores them.
export interface MlClient {
  call<T = unknown>(path: string, body: unknown, timeoutMs?: number): Promise<T>;
}

export class MlOff extends Error {
  statusCode = 503;
  constructor(msg = 'The ML worker is not set up or not answering. Ask your administrator.') { super(msg); }
}

export function httpMlClient(base: string): MlClient {
  return {
    async call<T>(path: string, body: unknown, timeoutMs = 120_000): Promise<T> {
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
    },
  };
}
