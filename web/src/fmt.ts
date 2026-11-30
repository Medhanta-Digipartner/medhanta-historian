export const TZ = 'Asia/Kolkata';
// One date style in every Medhanta product: "30 Nov 2026, 22:30 IST" (day, month, year, 24 h, plant time).
const dtf = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const tf = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const dtfSec = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
/** With the seconds, for raw readings: "30 Nov 2026, 22:30:15 IST". */
export const whenSec = (d: string | number | Date | null | undefined) => (d == null ? '-' : `${dtfSec.format(new Date(d)).replace(/\bSept\b/, 'Sep')} IST`);
export const when = (d: string | number | Date | null | undefined) => (d == null ? '-' : `${dtf.format(new Date(d)).replace(/\bSept\b/, 'Sep')} IST`);
export const time = (d: string | number | Date | null | undefined) => (d == null ? '-' : tf.format(new Date(d)));
export function num(v: number | null | undefined, unit = '') {
  if (v == null || !Number.isFinite(v)) return '-';
  const a = Math.abs(v);
  const s = a >= 100000 ? Math.round(v).toLocaleString('en-IN') : a >= 1000 ? v.toFixed(0) : a >= 100 ? v.toFixed(1) : a >= 1 ? v.toFixed(2) : v.toFixed(3);
  return unit ? `${s} ${unit}` : s;
}
export function dur(s: number | null | undefined) {
  if (s == null) return '-';
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400 * 2) return `${(s / 3600).toFixed(1)} h`;
  return `${(s / 86400).toFixed(1)} d`;
}
/** A time span given in days, as people say it: "8 h", "2.6 days". */
export const days = (d: number | null | undefined) => (d == null ? '-' : d < 2 ? `${Math.max(1, Math.round(d * 24))} h` : `${d.toFixed(1)} days`);
export const ago = (d: string | null | undefined) => (d ? dur((Date.now() - new Date(d).getTime()) / 1000) + ' ago' : 'never');
export const short = (name: string) => name.slice(name.indexOf('.') + 1);
/** Limit state of a value: ok | alert | action | none */
export function limitState(v: number | null | undefined, l: { alertLo?: number | null; alertHi?: number | null; actionLo?: number | null; actionHi?: number | null }) {
  if (v == null) return 'none';
  if ((l.actionLo != null && v < l.actionLo) || (l.actionHi != null && v > l.actionHi)) return 'action';
  if ((l.alertLo != null && v < l.alertLo) || (l.alertHi != null && v > l.alertHi)) return 'alert';
  return l.alertLo != null || l.alertHi != null || l.actionLo != null || l.actionHi != null ? 'ok' : 'none';
}
