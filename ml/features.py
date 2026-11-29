"""Shared data helpers: resampling to fixed windows, running masks, event windows.

Everything works on plain numpy: t = epoch seconds (float64), tags = {name: float array}. Missing data is NaN.
Why resample: raw tags arrive at different rates (deadband, report-by-exception). The ML methods need one row
per time step, so we average per window, the same way the historian's 1-min / 1-h rollups do.
"""
from __future__ import annotations

import numpy as np

# Numeric tags used for multivariate models, per simulated machine (counters, states and ids are not process
# variables, so they stay out). The app can send any other set.
MACHINE_TAGS = {
    "PRESS-01": ["TurretSpeed", "MainForce", "PreForce", "EjectionForce", "TabletWeight", "FillDepth", "MotorCurrent"],
    "AHU-03": ["RoomDP", "SupplyTemp", "RoomTemp", "RoomRH", "Particles05", "Particles5", "FilterDP", "FanSpeed", "Airflow"],
    "PUMP-07": ["VibRMS", "VibPeak", "BearingTemp", "MotorCurrent", "DischargePressure", "SuctionPressure", "Flow"],
}
RUNNING_TAG = {"PRESS-01": "Running", "AHU-03": "FanRunning", "PUMP-07": "Running"}
# Counts are Poisson-like and skewed: modelling log(1+x) makes them roughly normal (standard for particle counts).
LOG_TAGS = {"Particles05", "Particles5"}


def as_array(x) -> np.ndarray:
    return np.asarray([np.nan if v is None else v for v in x], dtype=float) if isinstance(x, list) else np.asarray(x, float)


def resample(t: np.ndarray, tags: dict[str, np.ndarray], step: float, t0: float | None = None, t1: float | None = None,
             how: str = "mean") -> tuple[np.ndarray, dict[str, np.ndarray]]:
    """Window statistics on a fixed grid [t0, t1) with width `step` seconds. how = mean | median | std | max | min.

    Returns (window start times, {tag: values}); a window with no samples is NaN.
    """
    t = np.asarray(t, float)
    t0 = float(np.floor((t.min() if t0 is None else t0) / step) * step)
    t1 = float(t.max() + 1e-9 if t1 is None else t1)
    nb = max(1, int(np.ceil((t1 - t0) / step)))
    idx = np.floor((t - t0) / step).astype(np.int64)
    ok = (idx >= 0) & (idx < nb)
    grid = t0 + np.arange(nb) * step
    out: dict[str, np.ndarray] = {}
    for name, v in tags.items():
        v = np.asarray(v, float)
        m = ok & np.isfinite(v)
        ii, vv = idx[m], v[m]
        cnt = np.bincount(ii, minlength=nb).astype(float)
        with np.errstate(invalid="ignore", divide="ignore"):
            if how == "mean":
                r = np.bincount(ii, vv, minlength=nb) / cnt
            elif how == "std":
                s1 = np.bincount(ii, vv, minlength=nb)
                s2 = np.bincount(ii, vv * vv, minlength=nb)
                r = np.sqrt(np.maximum(s2 / cnt - (s1 / cnt) ** 2, 0.0))
            elif how in ("max", "min"):
                r = np.full(nb, -np.inf if how == "max" else np.inf)
                (np.maximum if how == "max" else np.minimum).at(r, ii, vv)
            elif how == "median":
                r = np.full(nb, np.nan)
                order = np.argsort(ii, kind="stable")
                ii_s, vv_s = ii[order], vv[order]
                bounds = np.searchsorted(ii_s, np.arange(nb + 1))
                for b in np.nonzero(cnt)[0]:
                    r[b] = np.median(vv_s[bounds[b]:bounds[b + 1]])
            else:
                raise ValueError(how)
        r = np.where(cnt > 0, r, np.nan)
        out[name] = r
    return grid, out


def running_windows(t: np.ndarray, running: np.ndarray | None, step: float, grid: np.ndarray,
                    min_frac: float = 0.999, settle: int = 0) -> np.ndarray:
    """Boolean per window: the machine ran for the whole window (and `settle` windows before, to skip start-up)."""
    if running is None:
        return np.ones(len(grid), bool)
    _, r = resample(t, {"r": (np.asarray(running, float) > 0.5).astype(float)}, step, grid[0], grid[-1] + step)
    ok = np.nan_to_num(r["r"], nan=0.0) >= min_frac
    if settle > 0:
        bad = ~ok
        # a window is "settled" only if no stopped window in the previous `settle` windows
        csum = np.concatenate([[0], np.cumsum(bad)])
        lo = np.maximum(np.arange(len(ok)) - settle, 0)
        ok = ok & ((csum[np.arange(len(ok)) + 1] - csum[lo]) == 0)
    return ok


def transform(name: str, v: np.ndarray) -> np.ndarray:
    return np.log1p(np.maximum(v, 0)) if name in LOG_TAGS else v


def matrix(tags: dict[str, np.ndarray], names: list[str]) -> np.ndarray:
    return np.column_stack([transform(n, np.asarray(tags[n], float)) for n in names])


def interval_mask(grid: np.ndarray, step: float, intervals: list[tuple[float, float]], pad_before: float = 0.0,
                  pad_after: float = 0.0) -> np.ndarray:
    """True for windows overlapping any [start - pad_before, end + pad_after)."""
    m = np.zeros(len(grid), bool)
    for s, e in intervals:
        lo = np.searchsorted(grid + step, s - pad_before, side="right")
        hi = np.searchsorted(grid, e + pad_after, side="left")
        m[lo:hi] = True
    return m


def episodes(flag: np.ndarray, grid: np.ndarray, step: float) -> list[tuple[float, float, int, int]]:
    """Contiguous True runs as (start time, end time, first index, last index)."""
    out = []
    f = np.concatenate([[False], flag.astype(bool), [False]])
    d = np.diff(f.astype(int))
    for a, b in zip(np.nonzero(d == 1)[0], np.nonzero(d == -1)[0]):
        out.append((float(grid[a]), float(grid[b - 1] + step), int(a), int(b - 1)))
    return out


def k_of_n(flag: np.ndarray, k: int, n: int) -> np.ndarray:
    """Persistence rule: a window alarms when at least k of the last n windows were flagged.

    Why: single out-of-limit points are common in noisy plant data (and theory limits assume independent samples,
    which plant data is not). Requiring persistence cuts false alarms a lot for a few minutes of delay.
    """
    f = np.asarray(flag, float)
    c = np.concatenate([[0.0], np.cumsum(f)])
    i = np.arange(len(f))
    lo = np.maximum(i + 1 - n, 0)
    return (c[i + 1] - c[lo]) >= k


def causal_baseline(grid: np.ndarray, X: np.ndarray, valid: np.ndarray, days: int = 7,
                    groups: np.ndarray | None = None, min_days: int = 2) -> np.ndarray:
    """Per row, the median of the daily medians of the previous `days` days (same group only; NaN if too few).

    Why: some normal things drift slowly (a filter loads over months, an impeller wears). Subtracting the recent
    normal level lets MSPC look for events relative to the last week, while slow trends are left to the PdM trend
    module. Only past days are used, so this works the same live as in a replay.
    """
    day = np.floor(grid / 86400.0).astype(np.int64)
    d0 = day.min()
    nd = int(day.max() - d0 + 1)
    gs = [None] if groups is None else sorted(set(groups[valid]))
    out = np.full(X.shape, np.nan)
    for g in gs:
        gm = valid if g is None else (valid & (groups == g))
        daily = np.full((nd, X.shape[1]), np.nan)
        for i in np.unique(day[gm]):
            rows = gm & (day == i)
            if rows.sum() >= 12:
                daily[i - d0] = np.nanmedian(X[rows], axis=0)
        base = np.full((nd, X.shape[1]), np.nan)
        for i in range(nd):
            w = daily[max(0, i - days):i]
            w = w[np.all(np.isfinite(w), axis=1)]
            if len(w) >= min_days:
                base[i] = np.median(w, axis=0)
        rows = np.ones(len(grid), bool) if g is None else (groups == g)
        out[rows] = base[day[rows] - d0]
    return out
