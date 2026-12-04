import { useEffect, useState } from 'react';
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

export interface Me { id: number; username: string; fullName: string; permissions: string[] }
export const can = (me: Me, code: string) => me.permissions.includes(code);

export function useHash() {
  const [h, setH] = useState(window.location.hash);
  useEffect(() => { const f = () => setH(window.location.hash); window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f); }, []);
  const [path, query = ''] = h.replace(/^#/, '').split('?');
  return { path: path || '/', params: new URLSearchParams(query) };
}
export const go = (path: string) => { window.location.hash = path; };

const TABS: [string, string, string?][] = [
  ['/', 'Plant'], ['/trends', 'Trends'], ['/analytics', 'Analytics'], ['/readings', 'Readings'], ['/alarms', 'Alarms'], ['/batches', 'Batches'], ['/ml', 'ML'], ['/maintenance', 'Maintenance'], ['/reports', 'Reports'],
  ['/setup', 'Set-up'], ['/audit', 'Audit', 'historian.audit.read'],
];

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const { path, params } = useHash();
  useEffect(() => setMenu(false), [path]);
  useEffect(() => { get<Me>('/api/me').then(setMe).catch(() => {}); }, []);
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
  if (!me) return <div className="page"><p className="muted">Loading ...</p></div>;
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
  else page = <Overview />;
  return (
    <>
      <header className="bar">
        <a className="brand" href="#/"><img src="/medhanta-mark.png" alt="" /><span><b>Medhanta Historian</b><small>Plant data + ML</small></span></a>
        <button className="menu-btn" aria-expanded={menu} onClick={() => setMenu(!menu)}>{menu ? 'Close' : 'Menu'}</button>
        <nav className={menu ? 'open' : ''}>{TABS.filter(([, , p]) => !p || can(me, p)).map(([p, label]) =>
          <a key={p} className={`tab ${top === p || (p === '/' && top === '/machine') ? 'on' : ''}`} href={`#${p}`}>{label}</a>)}</nav>
        <span className="who"><span className="who-name">{me.fullName}</span><button className="link" onClick={logout}>Sign out</button></span>
      </header>
      {toast && <div className="toast" onClick={() => setToast(null)}>{toast}</div>}
      <main className="page">{page}</main>
    </>
  );
}
