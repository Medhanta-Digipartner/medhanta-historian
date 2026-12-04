"""DEMO ONLY: simulated QC lab results of the simulated press's batches (tablet hardness and dissolution), so the
soft sensor (ml/soft.py) has paired history to learn from on a demo installation and in the validation.

Physics (simple, stated so the validation can be judged):
  hardness_N   = H0 x (mean main compression force / F0)^1.5 x granule factor x lab error
                 granule factor = exp(0.035 x N(0,1)) per batch (powder property the press does not measure)
                 lab error 2 % (5 tablets)
  dissolution  = 92 - 45 x (hardness / H0 - 1) + lot effect N(0, 1.2) + lab error N(0, 0.8)  [% dissolved at 30 min]
H0 / F0 per recipe (1st product: ~560 mg tablet, 2nd: ~920 mg). The noise is drawn from the batch number with a
fixed hash (FNV-1a + mulberry32 + Box-Muller), so the same batch always gets the same result, here and in the app's
demo seed (server/demolab.ts, same numbers: see the shared test vectors in ml/tests/test_soft.py and
test/phase4.test.ts). Not plant data: every row made from this is marked DEMO.
"""
from __future__ import annotations

import math

H0 = (95.0, 140.0)          # N, hardness at the reference force
F0 = (15.0, 23.8)           # kN, reference main compression force (the recipe's normal running force)
SPEC = {                    # limit text as a LIMS / batch record would carry it
    "hardness": ("85 to 105 N", "125 to 155 N"),
    "dissolution": ("NLT 85 %", "NLT 85 %"),
}
TESTS = {"hardness": ("Hardness (mean of 5 tablets)", "N"), "dissolution": ("Dissolution, 30 min (mean of 6)", "%")}


def fnv1a(s: str) -> int:
    h = 0x811C9DC5
    for b in s.encode("utf-8"):
        h ^= b
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def _mulberry(a: int):
    def nxt():
        nonlocal a
        a = (a + 0x6D2B79F5) & 0xFFFFFFFF
        t = a
        t = ((t ^ (t >> 15)) * (t | 1)) & 0xFFFFFFFF
        t ^= (t + (((t ^ (t >> 7)) * (t | 61)) & 0xFFFFFFFF)) & 0xFFFFFFFF
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0
    return nxt


def gauss(batch: str, name: str) -> float:
    """A standard normal number fixed by the batch number and a name."""
    r = _mulberry(fnv1a(f"{batch}|{name}"))
    u1, u2 = max(r(), 1e-12), r()
    return math.sqrt(-2.0 * math.log(u1)) * math.cos(2.0 * math.pi * u2)


def lab_results(batch: str, recipe: int, main_force: float) -> dict[str, float]:
    """Simulated lab results of a batch from its mean running main compression force (kN)."""
    r = recipe % 2
    hard = H0[r] * (main_force / F0[r]) ** 1.5 * math.exp(0.035 * gauss(batch, "granule")) * (1 + 0.02 * gauss(batch, "lab_h"))
    diss = 92.0 - 45.0 * (hard / H0[r] - 1.0) + 1.2 * gauss(batch, "lot_d") + 0.8 * gauss(batch, "lab_d")
    return {"hardness": round(hard, 1), "dissolution": round(min(diss, 100.0), 1)}
