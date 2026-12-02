import { describe, expect, it } from 'vitest';
import { capability, cusum, imr, movingRanges, nelson, ruleBreakSummary, westernElectric, xbarR } from '../shared/spc.js';

const near = (a: number | null, b: number, eps = 1e-6) => { expect(a).not.toBeNull(); expect(Math.abs(a! - b)).toBeLessThan(eps); };

describe('I-MR chart (ported from Operations spc.ts)', () => {
  const values = [10, 12, 11, 13, 10, 11, 12, 11, 10, 12];
  it('moving ranges', () => {
    expect(movingRanges(values)).toEqual([2, 1, 2, 3, 1, 1, 1, 1, 2]);
  });
  it('centre, MR-bar, sigma-within and 3-sigma limits match the hand calculation', () => {
    const r = imr(values);
    near(r.mean, 11.2);
    near(r.mrBar!, 14 / 9);               // 1.555556
    near(r.sigmaWithin!, (14 / 9) / 1.128);
    near(r.ucl!, 11.2 + 3 * ((14 / 9) / 1.128));   // 15.33711
    near(r.lcl!, 11.2 - 3 * ((14 / 9) / 1.128));   // 7.06289
    near(r.mrUcl!, (14 / 9) * 3.267);              // 5.08200
    expect(r.capabilityNote).toMatch(/Too few points/);  // n=10 < 25
  });
  it('too few values for limits leaves the limits null', () => {
    const r = imr([1, 2, 3, 4, 5]);
    expect(r.ucl).toBeNull();
    expect(r.note).toMatch(/Too few values/);
  });
});

describe('Western Electric rules 1-4', () => {
  it('rule 1: one point beyond 3 sigma', () => {
    const f = westernElectric([0, 0, 0, 0, 10], 0, 1);
    expect(f[4]).toContain(1);
    expect(f[0]).toEqual([]);
  });
  it('rule 2: two of three beyond 2 sigma on one side', () => {
    expect(westernElectric([0, 2.5, 2.5], 0, 1)[2]).toContain(2);
  });
  it('rule 3: four of five beyond 1 sigma on one side', () => {
    expect(westernElectric([0, 1.5, 1.5, 1.5, 1.5], 0, 1)[4]).toContain(3);
  });
  it('rule 4: eight in a row on one side of the centre', () => {
    expect(westernElectric([1, 1, 1, 1, 1, 1, 1, 1], 0, 1)[7]).toContain(4);
  });
});

describe('Nelson rules (ported from LIMS lab-trend.ts)', () => {
  const rules = (xs: number[], c: number, s: number) => new Set(nelson(xs, c, s).map((b) => b.rule));
  it('rule 1: a point beyond 3 sigma', () => {
    const b = nelson([0, 0, 0, 10], 0, 1).find((x) => x.rule === 1);
    expect(b?.points).toEqual([4]);
  });
  it('rule 2: nine in a row on one side', () => {
    const b = nelson([1, 1, 1, 1, 1, 1, 1, 1, 1], 0, 1).find((x) => x.rule === 2);
    expect(b?.points).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
  it('rule 3: six rising in a row', () => {
    expect(rules([1, 2, 3, 4, 5, 6], 3.5, 10)).toContain(3);
  });
  it('rule 5: two of three beyond 2 sigma on one side', () => {
    expect(rules([0, 0, 2.5, 2.5], 0, 1)).toContain(5);
  });
  it('rule 6: four of five beyond 1 sigma on one side', () => {
    expect(rules([0, 1.5, 1.5, 1.5, 1.5], 0, 1)).toContain(6);
  });
});

describe('Xbar-R chart (new subgroup constants)', () => {
  const g = [[10, 12, 11, 13, 14], [11, 10, 12, 13, 14], [9, 11, 10, 12, 13], [12, 13, 11, 14, 10], [10, 11, 12, 13, 9]];
  it('grand mean, R-bar and A2/D3/D4 limits for n=5', () => {
    const r = xbarR(g);
    expect(r.n).toBe(5);
    near(r.grandMean!, 11.6);
    near(r.rBar!, 4);
    near(r.xUcl!, 11.6 + 0.577 * 4);   // 13.908
    near(r.xLcl!, 11.6 - 0.577 * 4);   // 9.292
    near(r.rUcl!, 2.114 * 4);          // 8.456
    near(r.rLcl!, 0);
    near(r.sigmaWithin!, 4 / 2.326);   // 1.71969
  });
  it('refuses unequal subgroup sizes', () => {
    expect(xbarR([[1, 2], [1, 2, 3]]).note).toMatch(/same size/);
  });
});

describe('process capability', () => {
  it('Cpk uses sigma-within, Ppk uses sigma-overall; both bounds', () => {
    const vals = Array<number>(25).fill(6);                 // mean 6, n = 25
    const c = capability(vals, 1, 2, 0, 12);
    near(c.cpk!, 2);     // min((12-6)/3, (6-0)/3) = 2
    near(c.ppk!, 1);     // same with sigma 2
    expect(c.note).toBeNull();
  });
  it('one-sided spec gives a one-sided index', () => {
    const c = capability(Array<number>(30).fill(6), 1, 1, null, 12);
    near(c.cpk!, 2);     // (12-6)/3
  });
  it('too few points -> no capability', () => {
    expect(capability([1, 2, 3], 1, 1, 0, 12).note).toMatch(/Too few points/);
  });
});

describe('two-sided tabular CUSUM (matches ml/spc.py on the shared vector)', () => {
  it('high-side drift', () => {
    const r = cusum([0, 0, 0, 1, 2, 3, 4, 5], 0, 0.5, 3);
    expect(r.cPlus).toEqual([0, 0, 0, 0.5, 2.0, 4.5, 8.0, 12.5]);
    expect(r.cMinus.every((x) => x === 0)).toBe(true);
    expect(r.firstOoc).toBe(5);
    expect(r.signal.slice(5)).toEqual([1, 1, 1]);
  });
  it('low-side drift', () => {
    const r = cusum([0, 0, -1, -2, -3], 0, 0.5, 2);
    expect(r.cMinus).toEqual([0, 0, 0.5, 2.0, 4.5]);
    expect(r.firstOoc).toBe(4);
    expect(r.signal[4]).toBe(-1);
  });
});

// Round 9 screen check: the same rule breaking 9 times is one line with a count, not the text 9 times.
describe('rule breaks grouped per rule', () => {
  it('writes "rule 1 (...) × 9; rule 2 (...)"', () => {
    const b = (rule: number) => ({ rule, text: `text ${rule}`, points: [1] });
    expect(ruleBreakSummary([...Array(9)].map(() => b(1)).concat([b(2)]).reverse())).toBe('rule 1 (text 1) × 9; rule 2 (text 2)');
    expect(ruleBreakSummary([])).toBe('');
  });
});
