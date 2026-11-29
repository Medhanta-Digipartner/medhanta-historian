// Dev API client: signs in through the dev sign-on stand-in and signs (e-signature) like a person would.
export const base = process.env.APP_URL ?? 'http://127.0.0.1:8131';
export async function signIn(login) {
  const r1 = await fetch(`${base}/login?login_hint=${login}`, { redirect: 'manual' });
  const pending = r1.headers.getSetCookie().find((c) => c.startsWith('hsignon='))?.split(';')[0];
  const r2 = await fetch(new URL(r1.headers.get('location'), base), { redirect: 'manual', headers: { cookie: pending } });
  const sid = r2.headers.getSetCookie().find((c) => c.startsWith('hsid='))?.split(';')[0];
  if (!sid) throw new Error(`sign-in failed for ${login}`);
  const api = async (method, path, body) => {
    const r = await fetch(`${base}${path}`, { method, headers: { cookie: sid, ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  // e-signature: start, then follow /sign/<id> -> core (stand-in) -> /cb as the same person
  const sign = async (action, payload, reason) => {
    const s = await api('POST', '/api/sign', { action, payload, reason });
    const a = await fetch(`${base}${s.url}`, { redirect: 'manual' });
    const pend = a.headers.getSetCookie().find((c) => c.startsWith('hsignon='))?.split(';')[0];
    const st = new URL(a.headers.get('location'), base).searchParams.get('state');
    const loc = new URL(`/cb?${new URLSearchParams({ state: st, code: login })}`, base);   // re-authentication at the stand-in
    const b = await fetch(loc, { redirect: 'manual', headers: { cookie: pend } });
    if (!String(b.headers.get('location')).startsWith('/#signed=')) throw new Error(`signature failed: ${b.status} ${await b.text()}`);
    return api('GET', `/api/sign/${s.id}`);
  };
  return { api, sign };
}

