import { useEffect, useRef, useState } from 'react';
import { get, post } from './api.js';
import { Overview } from './pages/Overview.js';
import { MachinePage } from './pages/Machine.js';
import { Trends } from './pages/Trends.js';
import { Analytics } from './pages/Analytics.js';
import { Alarms } from './pages/Alarms.js';
import { Batches } from './pages/Batches.js';
import { Reports } from './pages/Reports.js';
import { MlPage } from './pages/Ml.js';
import { Setup } from './pages/Setup.js';
import { Audit } from './pages/Audit.js';
import { Readings } from './pages/Readings.js';
import { Maintenance } from './pages/Maintenance.js';
import { Cpv } from './pages/Cpv.js';
import { Snapshot } from './pages/Snapshot.js';
import { Scan } from './pages/Scan.js';
import { setServerTime } from './clock.js';
import { onSessionEnd, remember, returnAfterSignIn } from './session.js';

export interface Me { id: number; username: string; fullName: string; permissions: string[] }
export const can = (me: Me, ...codes: string[]) => codes.some((c) => me.permissions.includes(c));

export function useHash() {
  const [h, setH] = useState(window.location.hash);
  useEffect(() => { const f = () => setH(window.location.hash); window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f); }, []);
  const [path, query = ''] = h.replace(/^#/, '').split('?');
  return { path: path || '/', params: new URLSearchParams(query) };
}
export const go = (path: string) => { window.location.hash = path; };

const TABS: [string, string, string?][] = [
  ['/', 'Plant'], ['/trends', 'Trends'], ['/analytics', 'Analytics'], ['/readings', 'Readings'], ['/alarms', 'Alarms'], ['/batches', 'Batches'], ['/ml', 'ML'], ['/maintenance', 'Maintenance'], ['/cpv', 'CPV', 'historian.cpv.read|historian.cpv.approve'], ['/reports', 'Reports'],
  ['/setup', 'Set-up'], ['/audit', 'Audit', 'historian.audit.read'],
];

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  // P-12: no session: the sign-in screen; "ended" when a signed-in screen was showing before
  const [signIn, setSignIn] = useState<'' | 'first' | 'ended'>('');
  const shown = useRef(false);
  useEffect(() => onSessionEnd(() => { setSignIn(shown.current ? 'ended' : 'first'); setMe(null); }), []);
  const [toast, setToast] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const { path, params } = useHash();
  useEffect(() => setMenu(false), [path]);
  // A simulated plant says so on every screen (GET /api/health needs no session); its server time sets the screens'
  // "now" (clock.ts) before any screen opens.
  const [simulated, setSimulated] = useState(false);
  useEffect(() => { get<{ simulated?: boolean; serverTime?: string }>('/api/health')
    .then((h) => { setServerTime(h.serverTime); setSimulated(!!h.simulated); }, () => {})
    .then(() => get<Me>('/api/me')).then((m) => {
    setMe(m);
    shown.current = true;
    // back from sign-in: open the page the person came for (e.g. a machine label scanned on a phone)
    returnAfterSignIn();
  }).catch(() => {}); }, []);
  // back from an e-signature: show the outcome and return to where the person was
  useEffect(() => {
    const m = /signed=([A-Za-z0-9_-]+)/.exec(window.location.hash);
    if (!m) return;
    get<{ done: boolean; outcome: { ok: boolean; error?: string } }>(`/api/sign/${m[1]}`).then((r) => {
      setToast(r.outcome?.ok ? 'Signed. The signature is recorded with your name, the time and your reason.' : `Not signed: ${r.outcome?.error ?? 'unknown'}`);
    }).catch(() => {});
    window.location.hash = sessionStorage.getItem('historian.return') ?? '#/';
  }, [path]);
  useEffect(() => { if (toast) { const t = setTimeout(() => setToast(null), 6000); return () => clearTimeout(t); } }, [toast]);
  const banner = simulated && <div className="sim-banner" role="note">Simulated demo data · fictional plant</div>;
  if (!me) return <>{banner}<div className="page">{signIn ? <div className="card" style={{ maxWidth: '26rem', margin: '3rem auto' }}>
    <h1>Medhanta Historian</h1>
    {signIn === 'ended' && <p className="notice">Your session has ended. Sign in again.</p>}
    <div><button className="primary" onClick={() => { remember(); window.location.href = '/login'; }}>Sign in</button></div>
  </div> : <p className="muted">Loading ...</p>}</div></>;
  const top = '/' + (path.split('/')[1] ?? '');
  const logout = async () => { const r = await post<{ logoutUrl: string | null }>('/api/logout'); window.location.href = r.logoutUrl ?? '/'; };
  let page;
  if (path.startsWith('/machine/')) page = <MachinePage id={Number(path.split('/')[2])} me={me} />;
  else if (path === '/trends') page = <Trends params={params} />;
  else if (path === '/analytics') page = <Analytics params={params} />;
  else if (path === '/readings') page = <Readings params={params} />;
  else if (path === '/maintenance') page = <Maintenance me={me} />;
  else if (path === '/alarms') page = <Alarms me={me} />;
  else if (path === '/batches') page = <Batches params={params} me={me} />;
  else if (path === '/ml') page = <MlPage me={me} params={params} />;
  else if (path === '/reports') page = <Reports params={params} />;
  else if (path === '/setup') page = <Setup me={me} />;
  else if (path === '/audit') page = <Audit />;
  else if (path === '/cpv') page = <Cpv me={me} />;
  else if (path.startsWith('/snapshot/')) page = <Snapshot id={Number(path.split('/')[2])} />;
  else if (path.startsWith('/m/')) page = <Scan itemId={path.split('/')[2] ?? ''} />;
  else page = <Overview />;
  return (
    <>
      {banner}
      <header className="bar">
        <a className="brand" href="#/"><img src="/medhanta-mark.png" alt="" /><span><b>Medhanta Historian</b><small>Plant data + ML</small></span></a>
        <button className="menu-btn" aria-expanded={menu} onClick={() => setMenu(!menu)}>{menu ? 'Close' : 'Menu'}</button>
        <nav className={menu ? 'open' : ''}>{TABS.filter(([, , p]) => !p || can(me, ...p.split('|'))).map(([p, label]) =>
          <a key={p} className={`tab ${top === p || (p === '/' && top === '/machine') ? 'on' : ''}`} href={`#${p}`}>{label}</a>)}</nav>
        <span className="who"><span className="who-name">{me.fullName}</span><button className="link" onClick={logout}>Sign out</button></span>
      </header>
      {toast && <div className="toast" onClick={() => setToast(null)}>{toast}</div>}
      <main className="page">{page}</main>
    </>
  );
}
