"""SPC on dense raw series for the Historian trends "SPC" mode (upgrade phase 1, A3).

The app owns the subgroup statistics and the Western Electric / Nelson rule flags (shared/spc.ts, decimal-free float64);
this worker only runs the CUSUM over dense points, where numpy is fast. The definition is identical to the app-side
cusum in shared/spc.ts, so the two agree on the shared test vector (tests/test_spc.py).

Two-sided tabular CUSUM (the same running-sum shape as the wear-onset CUSUM in pdm.py, without the reset):
  C+_i = max(0, C+_{i-1} + (x_i - (target + k)))
  C-_i = max(0, C-_{i-1} + ((target - k) - x_i))
A point is out of control when a sum passes the decision interval h (signal +1 high, -1 low). target, k and h are in the
values' own units (often k ~ 0.5*sigma, h ~ 4-5*sigma).
"""
from __future__ import annotations

import numpy as np


def cusum(values, target: float, k: float, h: float) -> dict:
    x = np.asarray(values, dtype=float)
    n = len(x)
    c_plus = np.zeros(n)
    c_minus = np.zeros(n)
    signal = np.zeros(n, dtype=int)
    cp = cm = 0.0
    first_ooc = None
    for i in range(n):
        xi = x[i]
        if not np.isfinite(xi):          # a gap neither grows nor resets the sums (hold last)
            c_plus[i] = cp
            c_minus[i] = cm
            continue
        cp = max(0.0, cp + (xi - (target + k)))
        cm = max(0.0, cm + ((target - k) - xi))
        c_plus[i] = cp
        c_minus[i] = cm
        s = 1 if cp > h else (-1 if cm > h else 0)
        signal[i] = s
        if s != 0 and first_ooc is None:
            first_ooc = i
    return {"target": float(target), "k": float(k), "h": float(h),
            "c_plus": c_plus, "c_minus": c_minus, "signal": signal, "first_ooc": first_ooc}
