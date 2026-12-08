// P-12: when the session ends (an API call answers 401) the screen shows Sign in instead of empty lists, and signing in
// comes back to the same page (kept in this browser tab only).
const KEY = 'medhanta.returnTo';
let ended: (() => void) | null = null;
const here = () => location.pathname + location.search + location.hash;
export function onSessionEnd(fn: () => void) { ended = fn; }
export function sessionEnded() { remember(); ended?.(); }
export function remember() { if (here() !== '/') sessionStorage.setItem(KEY, here()); }
export function returnAfterSignIn() {
  const back = sessionStorage.getItem(KEY);
  sessionStorage.removeItem(KEY);
  if (back && back.startsWith('/') && !back.startsWith('//') && back !== here()) location.replace(back);
}
// 1.28.40: after the session ends, calls still in flight answer 401; the sign-in screen already shows it, so their
// rejections are not reported again as uncaught errors in the console. Other errors are reported as before.
if (typeof window !== 'undefined') {
  window.addEventListener('unhandledrejection', (e) => { if ((e.reason as { status?: unknown } | null)?.status === 401) e.preventDefault(); });
}
