import { serverNowMs } from './clock.js';
export const TZ = 'Asia/Kolkata';
// One date style in every Medhanta product: "30 Nov 2026, 22:30 IST" (day, month, year, 24 h, plant time).
const dtf = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const tf = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const dtfSec = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
/** With the seconds, for raw readings: "30 Nov 2026, 22:30:15 IST". */
export const whenSec = (d: string | number | Date | null | undefined) => (d == null ? '-' : `${dtfSec.format(new Date(d)).replace(/\bSept\b/, 'Sep')} IST`);
export const when = (d: string | number | Date | null | undefined) => (d == null ? '-' : `${dtf.format(new Date(d)).replace(/\bSept\b/, 'Sep')} IST`);
export const time = (d: string | number | Date | null | undefined) => (d == null ? '-' : tf.format(new Date(d)));
// Numbers in one style everywhere: Indian digit grouping (1,23,456), decimals by size.
const nf = [0, 1, 2, 3].map((d) => new Intl.NumberFormat('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d }));
/** A plain number in the app's style (Indian grouping); `digits` fixes the decimals. */
export const fmtNum = (v: number, digits: number) => nf[Math.max(0, Math.min(3, digits))]!.format(v);
export function num(v: number | null | undefined, unit = '') {
  if (v == null || !Number.isFinite(v)) return '-';
  const a = Math.abs(v);
  const s = fmtNum(v, a >= 1000 ? 0 : a >= 100 ? 1 : a >= 1 ? 2 : 3);
  return unit ? `${s} ${unitText(unit)}` : s;
}
/** A validated range in words: "10.00 – 20.00 kN", "≤ 600.0 N" (no lower limit), "≥ 5.00 kN" (no upper), "none". */
export function rangeText(lo: number | null | undefined, hi: number | null | undefined, unit = '') {
  const u = unit ? ` ${unitText(unit)}` : '';
  if (lo != null && hi != null) return `${num(lo)} – ${num(hi)}${u}`;
  if (hi != null) return `≤ ${num(hi)}${u}`;
  if (lo != null) return `≥ ${num(lo)}${u}`;
  return 'none';
}
/** A count (whole number, Indian grouping). */
export const count = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? '-' : fmtNum(Math.round(v), 0));
/** Units as people write them: degC -> °C, m3/h -> m³/h, /m3 -> /m³ (machines send plain ASCII). */
export function unitText(u: string | null | undefined) {
  if (!u) return '';
  return u.replace(/^deg\s?C$/i, '°C').replace(/^deg\s?F$/i, '°F').replace(/m3\b/g, 'm³').replace(/m2\b/g, 'm²');
}
/** An on/off flag in words: a run flag as Running / Stopped, other flags as On / Off. */
export const onOff = (v: number | null | undefined, role?: string) => (v == null ? '-' : role === 'run' ? (v >= 0.5 ? 'Running' : 'Stopped') : v >= 0.5 ? 'On' : 'Off');
/** Machine state codes in words (the press's State tag: 0 stopped, 1 running, 2 fault, 3 changeover). */
export const STATE_WORDS: Record<number, string> = { 0: 'Stopped', 1: 'Running', 2: 'Fault', 3: 'Changeover' };
/** A state code in words; an unknown code as "state 7"; a mix (an average that is not a whole code) as "mixed". */
export function stateWord(v: number | null | undefined) {
  if (v == null || !Number.isFinite(v)) return '-';
  if (Math.abs(v - Math.round(v)) > 1e-6) return 'mixed';
  return STATE_WORDS[Math.round(v)] ?? `state ${Math.round(v)}`;
}
/** A tag's value for display: an on/off flag or a machine state in words, a number in the app's style. */
export const tagValue = (t: { value: number | null | undefined; dataType?: string; role?: string }) =>
  t.dataType === 'bool' || t.role === 'run' ? onOff(t.value, t.role) : t.role === 'state' ? stateWord(t.value) : num(t.value);
/** The mark on an alarm raised under a limit version that was never signed (before limits had to be signed). */
export const UNSIGNED_LIMIT = 'raised on an unsigned limit (before QA signing)';
/** A duration in one style: "45 s", "12 min", "1 h", "1 h 30 min", "2.5 days" (two days and more). */
export function dur(s: number | null | undefined) {
  if (s == null || !Number.isFinite(s)) return '-';
  if (s < 60) return `${Math.round(s)} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  if (s < 86400 * 2) { const h = Math.floor(m / 60), r = m % 60; return r ? `${h} h ${r} min` : `${h} h`; }
  return `${fmtNum(s / 86400, 1)} days`;
}
/** A time span given in days, as people say it: "8 h", "2.6 days". */
export const days = (d: number | null | undefined) => (d == null ? '-' : d < 2 ? `${Math.max(1, Math.round(d * 24))} h` : `${fmtNum(d, 1)} days`);
export const ago = (d: string | null | undefined) => (d ? dur((serverNowMs() - new Date(d).getTime()) / 1000) + ' ago' : 'never');
/** A tag name for people: "EQ-TPR-01.MainForce". Tags imported with a prefix that already ended in a dot are stored as
 * "EQ-TPR-01..MainForce"; the stored name stays (expressions and links use it), only the shown name loses the double dot. */
export const tagLabel = (name: string | null | undefined) => (name ?? '').replace(/\.{2,}/g, '.');
/** The tag's own part without the machine code: "MainForce". */
export const short = (name: string) => { const n = tagLabel(name); return n.slice(n.indexOf('.') + 1); };
/** Limit state of a value: ok | alert | action | none */
export function limitState(v: number | null | undefined, l: { alertLo?: number | null; alertHi?: number | null; actionLo?: number | null; actionHi?: number | null }) {
  if (v == null) return 'none';
  if ((l.actionLo != null && v < l.actionLo) || (l.actionHi != null && v > l.actionHi)) return 'action';
  if ((l.alertLo != null && v < l.alertLo) || (l.alertHi != null && v > l.alertHi)) return 'alert';
  return l.alertLo != null || l.alertHi != null || l.actionLo != null || l.actionHi != null ? 'ok' : 'none';
}
