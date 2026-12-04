// DEMO ONLY: simulated QC lab results of the simulated press's batches, the same physics and the same numbers as
// sim/lab.py (see there; shared test vectors in ml/tests/test_soft.py and test/phase4.test.ts). The demo seed stores them
// in demo_lab_results so the soft sensor has paired history on a demo installation. Never plant data.

export const DEMO_LAB = {
  H0: [95.0, 140.0],                 // N, hardness at the reference force
  F0: [15.0, 23.8],                  // kN, reference main compression force
  SPEC: { hardness: ['85 to 105 N', '125 to 155 N'], dissolution: ['NLT 85 %', 'NLT 85 %'] } as Record<string, [string, string]>,
  TESTS: { hardness: ['Hardness (mean of 5 tablets)', 'N'], dissolution: ['Dissolution, 30 min (mean of 6)', '%'] } as Record<string, [string, string]>,
};

export function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(s, 'utf8')) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function mulberry(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1) >>> 0;
    t = (t ^ ((t + (Math.imul(t ^ (t >>> 7), t | 61) >>> 0)) >>> 0)) >>> 0;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A standard normal number fixed by the batch number and a name. */
export function gauss(batch: string, name: string): number {
  const r = mulberry(fnv1a(`${batch}|${name}`));
  const u1 = Math.max(r(), 1e-12), u2 = r();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

const round1 = (x: number) => Math.round(x * 10) / 10;

/** Simulated lab results of a batch from its mean running main compression force (kN). */
export function demoLabResults(batch: string, recipe: number, mainForce: number) {
  const r = recipe % 2;
  const H0 = DEMO_LAB.H0[r]!, F0 = DEMO_LAB.F0[r]!;
  const hard = H0 * (mainForce / F0) ** 1.5 * Math.exp(0.035 * gauss(batch, 'granule')) * (1 + 0.02 * gauss(batch, 'lab_h'));
  const diss = 92 - 45 * (hard / H0 - 1) + 1.2 * gauss(batch, 'lot_d') + 0.8 * gauss(batch, 'lab_d');
  return { hardness: round1(hard), dissolution: round1(Math.min(diss, 100)) };
}
