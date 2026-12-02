/**
 * Statistical process control (SPC) for the Historian trends "SPC" mode (upgrade phase 1, A3). Ported from the two
 * Medhanta SPC engines so the Historian matches their behaviour:
 *   - Operations server/spc.ts  : individuals/moving-range limits, Western Electric rules 1-4, sigma-within (MR̄/d2)
 *                                 and sigma-overall, Cpk/Ppk.
 *   - LIMS shared/templates/lab-trend.ts : the eight Nelson rules, zones, Cpk/Ppk.
 * New here (not in either engine): the Xbar-R subgroup constants (A2, D3, D4 by subgroup size) and a two-sided tabular
 * CUSUM. The dense-raw CUSUM runs in the ML worker (ml/spc.py) on the same definition; this app-side copy keeps SPC
 * working when the worker is unset, and the two agree on the shared test vector.
 *
 * Pure functions over plain numbers (the Historian computes every other statistic in float64 too — SQL avg/stddev).
 * Fixed constants from ASTM E2587 / standard SPC tables; d2 = 1.128 and D4 = 3.267 for moving ranges of two.
 */

// ---------------------------------------------------------------------------------------------- constants
/** d2 for a moving range of two (sigma-within = MR̄ / d2). */
export const D2_MR = 1.128;
/** D4 for the moving-range chart of two (upper limit = D4 · MR̄). */
export const D4_MR = 3.267;

/** Xbar-R subgroup constants by subgroup size n (A2 for the Xbar limits, D3/D4 for the range chart, d2 for sigma). */
export const XBAR_R: Record<number, { A2: number; D3: number; D4: number; d2: number }> = {
  2: { A2: 1.880, D3: 0, D4: 3.267, d2: 1.128 },
  3: { A2: 1.023, D3: 0, D4: 2.574, d2: 1.693 },
  4: { A2: 0.729, D3: 0, D4: 2.282, d2: 2.059 },
  5: { A2: 0.577, D3: 0, D4: 2.114, d2: 2.326 },
  6: { A2: 0.483, D3: 0, D4: 2.004, d2: 2.534 },
  7: { A2: 0.419, D3: 0.076, D4: 1.924, d2: 2.704 },
  8: { A2: 0.373, D3: 0.136, D4: 1.864, d2: 2.847 },
  9: { A2: 0.337, D3: 0.184, D4: 1.816, d2: 2.970 },
  10: { A2: 0.308, D3: 0.223, D4: 1.777, d2: 3.078 },
};

/** Fewest points before limits are drawn (fewer are too rough to flag anything) — same as Operations. */
export const MIN_FOR_LIMITS = 10;
/** Fewest subgroups for an Xbar-R chart. */
export const MIN_SUBGROUPS = 5;
/** Fewest points before Cpk/Ppk are shown — same as Operations/LIMS. */
export const MIN_FOR_CAPABILITY = 25;

// ---------------------------------------------------------------------------------------------- small helpers
export const mean = (xs: number[]): number => xs.reduce((a, x) => a + x, 0) / xs.length;

/** Sample standard deviation (n − 1); null for fewer than two values. */
export function sampleStd(xs: number[]): number | null {
  if (xs.length < 2) return null;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
}

/** Moving ranges |xᵢ − xᵢ₋₁| (length n − 1, oldest first). */
export const movingRanges = (xs: number[]): number[] => xs.slice(1).map((x, i) => Math.abs(x - xs[i]!));

// ---------------------------------------------------------------------------------------------- Western Electric
export type WeRule = 1 | 2 | 3 | 4;
export const WE_RULE_TEXT: Record<WeRule, string> = {
  1: 'one value beyond the control limits (3 sigma)',
  2: 'two of three values beyond 2 sigma on the same side',
  3: 'four of five values beyond 1 sigma on the same side',
  4: 'eight values in a row on one side of the centre',
};

/** Western Electric rules 1-4; each flag is on the point that completes the pattern (ported from Operations spc.ts). */
export function westernElectric(xs: number[], centre: number, sigma: number): WeRule[][] {
  const z = xs.map((x) => (x - centre) / sigma);
  const side = (i: number) => Math.sign(z[i]!);
  const flags: WeRule[][] = xs.map(() => []);
  const kOfM = (i: number, k: number, m: number, level: number) => {
    if (i < m - 1 || side(i) === 0) return false;
    const s = side(i);
    if (Math.abs(z[i]!) <= level) return false;
    let count = 0;
    for (let j = i - m + 1; j <= i; j++) if (side(j) === s && Math.abs(z[j]!) > level) count++;
    return count >= k;
  };
  for (let i = 0; i < xs.length; i++) {
    if (Math.abs(z[i]!) > 3) flags[i]!.push(1);
    if (kOfM(i, 2, 3, 2)) flags[i]!.push(2);
    if (kOfM(i, 4, 5, 1)) flags[i]!.push(3);
    if (i >= 7 && side(i) !== 0) {
      let same = true;
      for (let j = i - 7; j < i; j++) if (side(j) !== side(i)) { same = false; break; }
      if (same) flags[i]!.push(4);
    }
  }
  return flags;
}

// ---------------------------------------------------------------------------------------------- Nelson rules
export const NELSON_RULE_TEXT: Readonly<Record<number, string>> = {
  1: 'One point more than 3 sigma from the centre line',
  2: 'Nine points in a row on the same side of the centre line',
  3: 'Six points in a row steadily rising or steadily falling',
  4: 'Fourteen points in a row alternating up and down',
  5: 'Two of three points in a row more than 2 sigma from the centre, on the same side',
  6: 'Four of five points in a row more than 1 sigma from the centre, on the same side',
  7: 'Fifteen points in a row within 1 sigma of the centre (either side)',
  8: 'Eight points in a row more than 1 sigma from the centre, on both sides',
};

export interface RuleBreak { rule: number; text: string; points: number[] }

/** The eight Nelson rules (ported from LIMS lab-trend.ts). Overlapping windows of one rule are joined; points 1-based. */
/** One line per broken rule with how often it broke, in rule order: "rule 1 (one point beyond 3 sigma) × 9". */
export function ruleBreakSummary(breaks: RuleBreak[]): string {
  const n = new Map<number, { text: string; count: number }>();
  for (const b of breaks) { const e = n.get(b.rule); if (e) e.count++; else n.set(b.rule, { text: b.text, count: 1 }); }
  return [...n.entries()].sort((a, b) => a[0] - b[0])
    .map(([rule, e]) => `rule ${rule} (${e.text})${e.count > 1 ? ` × ${e.count}` : ''}`).join('; ');
}

export function nelson(xs: number[], centre: number, sigma: number): RuleBreak[] {
  const n = xs.length;
  const z = xs.map((v) => (v - centre) / sigma);
  const side = z.map((v) => (v > 0 ? 1 : v < 0 ? -1 : 0));
  const out: Record<number, { from: number; to: number; points: number[] }[]> = { 1: [], 2: [], 3: [], 4: [], 5: [], 6: [], 7: [], 8: [] };
  const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, k) => a + k);
  for (let i = 0; i < n; i++) {
    if (Math.abs(z[i]!) > 3) out[1]!.push({ from: i, to: i, points: [i] });
    if (i >= 8) { const s = side.slice(i - 8, i + 1); if (s[0] !== 0 && s.every((v) => v === s[0])) out[2]!.push({ from: i - 8, to: i, points: range(i - 8, i) }); }
    if (i >= 5) {
      const w = range(i - 5, i);
      const up = w.slice(1).every((k) => xs[k]! > xs[k - 1]!);
      const down = w.slice(1).every((k) => xs[k]! < xs[k - 1]!);
      if (up || down) out[3]!.push({ from: i - 5, to: i, points: w });
    }
    if (i >= 13) {
      const w = range(i - 13, i);
      const dir = w.slice(1).map((k) => Math.sign(xs[k]! - xs[k - 1]!));
      if (dir.every((v, k) => v !== 0 && (k === 0 || v === -dir[k - 1]!))) out[4]!.push({ from: i - 13, to: i, points: w });
    }
    if (i >= 2) for (const s of [1, -1]) { const beyond = range(i - 2, i).filter((k) => z[k]! * s > 2); if (beyond.length >= 2) out[5]!.push({ from: i - 2, to: i, points: beyond }); }
    if (i >= 4) for (const s of [1, -1]) { const beyond = range(i - 4, i).filter((k) => z[k]! * s > 1); if (beyond.length >= 4) out[6]!.push({ from: i - 4, to: i, points: beyond }); }
    if (i >= 14 && range(i - 14, i).every((k) => Math.abs(z[k]!) <= 1)) out[7]!.push({ from: i - 14, to: i, points: range(i - 14, i) });
    if (i >= 7) { const w = range(i - 7, i); if (w.every((k) => Math.abs(z[k]!) > 1) && w.some((k) => side[k] === 1) && w.some((k) => side[k] === -1)) out[8]!.push({ from: i - 7, to: i, points: w }); }
  }
  const breaks: RuleBreak[] = [];
  for (let rule = 1; rule <= 8; rule++) {
    let cur: { from: number; to: number; points: number[] } | null = null;
    const flush = () => { if (cur) breaks.push({ rule, text: NELSON_RULE_TEXT[rule]!, points: [...new Set(cur.points)].sort((a, b) => a - b).map((k) => k + 1) }); };
    for (const w of out[rule]!) {
      if (cur && w.from <= cur.to) cur = { from: cur.from, to: Math.max(cur.to, w.to), points: [...cur.points, ...w.points] };
      else { flush(); cur = { ...w, points: [...w.points] }; }
    }
    flush();
  }
  return breaks;
}

// ---------------------------------------------------------------------------------------------- capability
export interface Capability { cpk: number | null; ppk: number | null; note: string | null }

/** Cpk (sigma-within) and Ppk (sigma-overall): min(USL − mean, mean − LSL) / (3 sigma); one-sided when only one bound. */
export function capability(values: number[], sigmaWithin: number | null, sigmaOverall: number | null, lsl: number | null, usl: number | null): Capability {
  const n = values.length;
  if (n < MIN_FOR_CAPABILITY) return { cpk: null, ppk: null, note: `Too few points: ${n} of ${MIN_FOR_CAPABILITY} needed.` };
  if (lsl == null && usl == null) return { cpk: null, ppk: null, note: 'No specification limits given.' };
  if (!sigmaWithin || !sigmaOverall) return { cpk: null, ppk: null, note: 'All values are the same, so capability cannot be calculated.' };
  const m = mean(values);
  const nearest = (sigma: number) => {
    const cands: number[] = [];
    if (usl != null) cands.push((usl - m) / (3 * sigma));
    if (lsl != null) cands.push((m - lsl) / (3 * sigma));
    return Math.min(...cands);
  };
  return { cpk: nearest(sigmaWithin), ppk: nearest(sigmaOverall), note: null };
}

// ---------------------------------------------------------------------------------------------- I-MR chart
export interface Spec { lsl?: number | null; usl?: number | null }
export interface ImrResult {
  n: number; mean: number | null; mrBar: number | null; sigmaWithin: number | null; sigmaOverall: number | null;
  ucl: number | null; lcl: number | null; mrUcl: number | null; mr: (number | null)[];
  weFlags: WeRule[][]; nelson: RuleBreak[]; cpk: number | null; ppk: number | null; capabilityNote: string | null;
  note: string | null;
}

/** Individuals / moving-range (I-MR) chart over a series of values (oldest first). */
export function imr(values: number[], spec: Spec = {}): ImrResult {
  const n = values.length;
  const mr: (number | null)[] = values.map((x, i) => (i === 0 ? null : Math.abs(x - values[i - 1]!)));
  const empty: ImrResult = { n, mean: null, mrBar: null, sigmaWithin: null, sigmaOverall: null, ucl: null, lcl: null, mrUcl: null,
    mr, weFlags: values.map(() => []), nelson: [], cpk: null, ppk: null, capabilityNote: null, note: null };
  if (n === 0) return { ...empty, note: 'No values.' };
  const xbar = mean(values);
  const mrBar = n >= 2 ? mean(mr.slice(1) as number[]) : null;
  const sigmaOverall = sampleStd(values);
  const sigmaWithin = mrBar != null ? mrBar / D2_MR : null;
  const flat = sigmaWithin != null && sigmaWithin === 0;
  const withLimits = n >= MIN_FOR_LIMITS && sigmaWithin != null && !flat;
  const ucl = withLimits ? xbar + sigmaWithin! * 3 : null;
  const lcl = withLimits ? xbar - sigmaWithin! * 3 : null;
  const mrUcl = withLimits ? mrBar! * D4_MR : null;
  const weFlags = withLimits ? westernElectric(values, xbar, sigmaWithin!) : values.map(() => []);
  const nel = withLimits ? nelson(values, xbar, sigmaWithin!) : [];
  const cap = capability(values, flat ? null : sigmaWithin, sigmaOverall, spec.lsl ?? null, spec.usl ?? null);
  return { n, mean: xbar, mrBar, sigmaWithin, sigmaOverall, ucl, lcl, mrUcl, mr, weFlags, nelson: nel,
    cpk: cap.cpk, ppk: cap.ppk, capabilityNote: cap.note, note: withLimits ? null : `Too few values for limits: ${n} of ${MIN_FOR_LIMITS}.` };
}

// ---------------------------------------------------------------------------------------------- Xbar-R chart
export interface XbarRResult {
  k: number; n: number; grandMean: number | null; rBar: number | null; sigmaWithin: number | null;
  A2: number | null; D3: number | null; D4: number | null;
  xUcl: number | null; xLcl: number | null; rUcl: number | null; rLcl: number | null;
  means: number[]; ranges: number[]; weFlags: WeRule[][]; nelson: RuleBreak[];
  cpk: number | null; ppk: number | null; capabilityNote: string | null; note: string | null;
}

/**
 * Xbar-R chart over equal-size subgroups (oldest first). The Xbar chart plots the subgroup means with centre = grand
 * mean and limits x̿ ± A2·R̄; the R chart plots the subgroup ranges with centre R̄ and limits D3·R̄ .. D4·R̄.
 * sigma-within = R̄ / d2 (for Cpk and the Nelson/WE zones on the means). Capability uses the individual values.
 */
export function xbarR(subgroups: number[][], spec: Spec = {}): XbarRResult {
  const k = subgroups.length;
  const sizes = new Set(subgroups.map((g) => g.length));
  const means = subgroups.map(mean);
  const ranges = subgroups.map((g) => Math.max(...g) - Math.min(...g));
  const values = subgroups.flat();
  const base: XbarRResult = { k, n: subgroups[0]?.length ?? 0, grandMean: null, rBar: null, sigmaWithin: null, A2: null, D3: null, D4: null,
    xUcl: null, xLcl: null, rUcl: null, rLcl: null, means, ranges, weFlags: means.map(() => []), nelson: [], cpk: null, ppk: null, capabilityNote: null, note: null };
  if (k === 0) return { ...base, note: 'No subgroups.' };
  if (sizes.size !== 1) return { ...base, note: 'Every subgroup must be the same size for an Xbar-R chart.' };
  const n = subgroups[0]!.length;
  const c = XBAR_R[n];
  if (!c) return { ...base, n, note: `Subgroup size ${n} is out of range (2-10) for Xbar-R.` };
  const grandMean = mean(means);
  const rBar = mean(ranges);
  const sigmaWithin = rBar / c.d2;          // spread of individuals; mean-of-means spread is this / sqrt(n)
  const withLimits = k >= MIN_SUBGROUPS && rBar > 0;
  const xUcl = withLimits ? grandMean + c.A2 * rBar : null;
  const xLcl = withLimits ? grandMean - c.A2 * rBar : null;
  const rUcl = withLimits ? c.D4 * rBar : null;
  const rLcl = withLimits ? c.D3 * rBar : null;
  // WE/Nelson on the subgroup means use the mean's own sigma = sigmaWithin / sqrt(n).
  const sigmaMean = sigmaWithin / Math.sqrt(n);
  const weFlags = withLimits ? westernElectric(means, grandMean, sigmaMean) : means.map(() => []);
  const nel = withLimits ? nelson(means, grandMean, sigmaMean) : [];
  const sigmaOverall = sampleStd(values);
  const cap = capability(values, rBar > 0 ? sigmaWithin : null, sigmaOverall, spec.lsl ?? null, spec.usl ?? null);
  return { k, n, grandMean, rBar, sigmaWithin, A2: c.A2, D3: c.D3, D4: c.D4, xUcl, xLcl, rUcl, rLcl, means, ranges,
    weFlags, nelson: nel, cpk: cap.cpk, ppk: cap.ppk, capabilityNote: cap.note,
    note: withLimits ? null : `Too few subgroups for limits: ${k} of ${MIN_SUBGROUPS}.` };
}

// ---------------------------------------------------------------------------------------------- CUSUM
export interface CusumResult {
  target: number; k: number; h: number;
  cPlus: number[]; cMinus: number[]; signal: (0 | 1 | -1)[]; firstOoc: number | null;
}

/**
 * Two-sided tabular CUSUM (same shape as the wear-onset CUSUM in ml/pdm.py, without the reset): the running sums of how
 * far the value drifts above / below the target beyond the slack k. A point is out of control when a sum passes the
 * decision interval h (signal +1 high, −1 low). target, k and h are all in the values' own units (often k ≈ 0.5·sigma,
 * h ≈ 4-5·sigma). firstOoc = the first index out of control. Mirrors ml/spc.py cusum() on the shared test vector.
 */
export function cusum(values: number[], target: number, k: number, h: number): CusumResult {
  const cPlus: number[] = [];
  const cMinus: number[] = [];
  const signal: (0 | 1 | -1)[] = [];
  let cp = 0, cm = 0, firstOoc: number | null = null;
  for (let i = 0; i < values.length; i++) {
    cp = Math.max(0, cp + (values[i]! - (target + k)));
    cm = Math.max(0, cm + ((target - k) - values[i]!));
    cPlus.push(cp);
    cMinus.push(cm);
    const s: 0 | 1 | -1 = cp > h ? 1 : cm > h ? -1 : 0;
    signal.push(s);
    if (s !== 0 && firstOoc == null) firstOoc = i;
  }
  return { target, k, h, cPlus, cMinus, signal, firstOoc };
}

/** Round for display: at most `places` decimals, dropping trailing zeros; null passes through. */
export const show = (v: number | null | undefined, places = 6): number | null =>
  v == null || !Number.isFinite(v) ? null : Number(v.toFixed(places));
