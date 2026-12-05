// Server "now": a simulated plant's server clock may differ from the browser's; the offset follows it.
// Set once at start from GET /api/health. Screens use it for live trend windows, default periods, "ago" and "Printed";
// timers and pure formatting of given times keep the browser's clock.
let offset = 0;
export function setServerTime(iso: string | undefined) { const t = iso ? Date.parse(iso) : NaN; if (!Number.isNaN(t)) offset = t - Date.now(); }
export const serverNowMs = () => Date.now() + offset;
export const serverNow = () => new Date(serverNowMs());
