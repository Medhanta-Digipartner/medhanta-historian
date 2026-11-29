"""Predictive maintenance: degradation trend and remaining useful life (RUL) for one signal.

Steps (each one is shown to the engineer):
  1. Hourly robust values (median while running; or the coefficient of variation for "scatter" signals).
  2. Optional load correction: regress the signal on operating covariates (e.g. ejection force on compression force)
     in the baseline period and keep the residual, so a heavier product does not look like wear.
  3. Baseline = median and robust sd (1.4826 x MAD) over a chosen good period.
  4. Onset: one-sided CUSUM on the robust z-score (k = 0.5 sd, h = 10 sd-hours); it resets when the last 24 h
     are back to normal (after a repair).
  5. After onset: fit a straight line and an exponential (P-F curve: x - baseline = c * e^(r t)); keep the better fit;
     the time it crosses the threshold is the RUL. A residual bootstrap gives a 10-90 % range.
  6. Sensor check first: a flatlined or spiking sensor gives "sensor suspect" instead of a maintenance warning.
Status: normal | watch (degrading, crossing far or unknown) | warn (RUL <= warn_days) | alarm (RUL <= alarm_days or
already over the threshold) | sensor_suspect | insufficient_data.
"""
from __future__ import annotations

import numpy as np

from .features import resample, running_windows

H = 3600.0
DAY = 86400.0


def hourly(t, v, running=None, stat="median", step=H, t0=None, t1=None):
    t = np.asarray(t, float)
    grid, r = resample(t, {"v": v}, step, t0, t1, how="median" if stat == "median" else "mean")
    if stat == "cv":
        _, s = resample(t, {"v": v}, step, grid[0], grid[-1] + step, how="std")
        with np.errstate(invalid="ignore", divide="ignore"):
            r["v"] = s["v"] / np.abs(r["v"])
    run = running_windows(t, running, step, grid, min_frac=0.9, settle=0)
    return grid, np.where(run, r["v"], np.nan)


def sensor_check(t, v, running=None, window=6 * H) -> str | None:
    """Look at the most recent `window` of raw data. Returns a reason string if the sensor looks broken."""
    t, v = np.asarray(t, float), np.asarray(v, float)
    m = (t >= t[-1] - window) & np.isfinite(v)
    if running is not None:
        m &= np.asarray(running, float) > 0.5
    x = v[m]
    if len(x) < 20:
        return None
    if np.nanstd(x) < 1e-9 * max(1.0, np.nanmax(np.abs(x))):
        return "flatline: the value has not changed for the last hours"
    med = np.median(x)
    mad = 1.4826 * np.median(np.abs(x - med)) + 1e-12
    # isolated spikes: many single points very far from their neighbours
    d = np.abs(x[1:-1] - 0.5 * (x[:-2] + x[2:]))
    if np.mean(d > 12 * mad) > 0.05:
        return "spiky: more than 5 % of readings jump far from their neighbours"
    return None


def analyze(t, v, running=None, threshold: float | None = None, threshold_rel: float | None = None,
            direction: str = "up", covariates: dict | None = None, baseline: tuple[float, float] | None = None,
            baseline_days: float = 14.0, stat: str = "median", warn_days: float = 7.0, alarm_days: float = 2.0,
            k: float = 0.5, h: float = 10.0, now: float | None = None, n_boot: int = 200, seed: int = 0,
            series: dict | None = None) -> dict:
    """Analyse one signal up to `now` (causal: nothing after `now` is used)."""
    t = np.asarray(t, float)
    v = np.asarray(v, float)
    now = float(t[-1] if now is None else now)
    if series is None:
        series = prepare(t, v, running, covariates, stat)
    grid, y = series["grid"], series["y"].copy()
    upto = grid < now
    grid, y = grid[upto], y[upto]
    b0, b1 = baseline or (grid[0] if len(grid) else now, (grid[0] if len(grid) else now) + baseline_days * DAY)
    bm = (grid >= b0) & (grid < b1) & np.isfinite(y)
    out = {"now": now, "status": "insufficient_data", "rul_days": None, "rul_range_days": None, "onset": None,
           "fit": None, "baseline": None, "threshold": None}
    if bm.sum() < 24 or now < b1:
        return out
    # load correction fitted on the baseline only
    if series.get("cov") is not None:
        C = series["cov"][upto]
        okc = bm & np.all(np.isfinite(C), axis=1)
        if okc.sum() >= 24:
            A = np.column_stack([np.ones(okc.sum()), C[okc]])
            beta, *_ = np.linalg.lstsq(A, y[okc], rcond=None)
            pred = np.column_stack([np.ones(len(y)), np.nan_to_num(C)]) @ beta
            y = y - (pred - np.mean(y[okc]))
            y[~np.all(np.isfinite(C), axis=1)] = np.nan
            out["correction"] = {"coef": beta.tolist(), "covariates": series["cov_names"]}
    sgn = 1.0 if direction == "up" else -1.0
    med = float(np.median(y[bm]))
    sd = float(1.4826 * np.median(np.abs(y[bm] - med))) or float(np.nanstd(y[bm])) or 1e-9
    thr = threshold if threshold is not None else (med * (1 + sgn * threshold_rel) if threshold_rel is not None else None)
    out["baseline"] = {"median": med, "sd": sd, "from": float(b0), "to": float(b1)}
    out["threshold"] = thr
    if series.get("sensor"):
        out["status"] = "sensor_suspect"
        out["sensor"] = series["sensor"]
        return out
    z = sgn * (y - med) / sd
    S, cur_onset = cusum(z, k)
    last = np.nonzero(np.isfinite(y))[0]
    if not len(last):
        return out
    i_now = last[-1]
    out["cusum"] = float(S[i_now])
    current = float(np.nanmedian(y[max(0, i_now - 5):i_now + 1]))
    out["current"] = current
    if S[i_now] < h or cur_onset[i_now] < 0:
        out["status"] = "normal"
        return out
    o = int(cur_onset[i_now])
    out["onset"] = float(grid[o])
    seg = np.arange(o, i_now + 1)
    seg = seg[np.isfinite(y[seg])]
    if len(seg) < 12:
        out["status"] = "watch"
        return out
    tt = (grid[seg] - now) / DAY      # days relative to now (negative = past)
    yy = y[seg]
    fit = fit_trend(tt, yy, med, sgn)
    out["fit"] = fit
    if thr is None:
        out["status"] = "watch"
        return out
    if sgn * (current - thr) >= 0:
        out["status"] = "alarm"
        out["rul_days"] = 0.0
        out["rul_range_days"] = [0.0, 0.0]
        return out
    # Too early for a time estimate until the signal has clearly moved (6 sd) for at least a day: early in a
    # P-F curve the fit is mostly noise and a number would mislead.
    # Also gated on a fit that explains the trend (r2 >= 0.6) and on 10 % of the way to the threshold.
    moved = sgn * (current - med) / sd
    progress = sgn * (current - med) / max(sgn * (thr - med), 1e-12)
    if moved < 6 or progress < 0.1 or fit.get("r2", 0) < 0.6 or (grid[i_now] - grid[o]) < DAY:
        out["status"] = "watch"
        out["note"] = "degrading, too early for a time estimate"
        return out
    # RUL = median over the fits at now, -6 h, -12 h, -18 h: one noisy hour should not swing the estimate
    ruls = []
    for back in (0.0, 0.25, 0.5, 0.75):
        mk = tt <= -back + 1e-9
        if mk.sum() >= 12:
            c = crossing(fit_trend(tt[mk], yy[mk], med, sgn), thr, med, sgn)
            ruls.append(np.inf if c is None else c)   # crossing is already in days from now
    # The estimate is the crossing of the CURRENT fit (the curve the screen draws), so number and chart agree; the fits
    # at -6/-12/-18 h only steady the status: it is "alarm"/"warn" when their median says so too.
    rul = float(ruls[0]) if ruls else None
    rul_med = float(np.median(ruls)) if ruls else None
    rul = None if rul is None or not np.isfinite(rul) else max(rul, 0.0)
    rng = np.random.default_rng(seed)
    boots = []
    if rul is not None and n_boot:
        # moving-block bootstrap (24 h blocks): plant residuals are autocorrelated, and resampling single hours
        # would make the range look far tighter than it really is
        resid = yy - predict(fit, tt, med)
        blk = min(24, len(resid))
        for _ in range(n_boot):
            starts = rng.integers(0, len(resid) - blk + 1, int(np.ceil(len(resid) / blk)))
            rb = np.concatenate([resid[s0:s0 + blk] for s0 in starts])[:len(resid)]
            yb = predict(fit, tt, med) + rb
            fb = fit_trend(tt, yb, med, sgn, kind=fit["kind"])
            c = crossing(fb, thr, med, sgn)
            boots.append(c if c is not None else np.inf)
    out["rul_days"] = None if rul is None else round(float(rul), 2)
    if boots:
        lo, hi = np.percentile(boots, [10, 90])
        if rul is not None:                            # the range always contains the estimate it is shown with
            lo, hi = min(lo, rul), max(hi, rul)
        out["rul_range_days"] = [round(float(lo), 2), None if not np.isfinite(hi) else round(float(hi), 2)]
    # status from the steadier of the two (current fit, median of the recent fits): one noisy hour moves neither alone
    steady = None if rul is None else (rul if rul_med is None or not np.isfinite(rul_med) else max(rul, rul_med))
    if steady is None:
        out["status"] = "watch"
    elif steady <= alarm_days:
        out["status"] = "alarm"
    elif steady <= warn_days:
        out["status"] = "warn"
    else:
        out["status"] = "watch"
    return out


def prepare(t, v, running=None, covariates=None, stat="median"):
    grid, y = hourly(t, v, running, stat)
    s = {"grid": grid, "y": y, "cov": None, "cov_names": None, "sensor": sensor_check(t, v, running)}
    if covariates:
        names = list(covariates)
        cols = [hourly(t, np.asarray(covariates[n], float), running, "median", t0=grid[0], t1=grid[-1] + H)[1] for n in names]
        s["cov"] = np.column_stack(cols)
        s["cov_names"] = names
    return s


def cusum(z: np.ndarray, k: float, reset_hours: int = 24):
    """One-sided CUSUM with reset. Returns S and, per step, the index where the current rise began (-1 if none)."""
    n = len(z)
    S = np.zeros(n)
    onset = np.full(n, -1)
    s, start = 0.0, -1
    hist: list[float] = []
    for i in range(n):
        zi = z[i]
        if np.isfinite(zi):
            hist.append(zi)
            if len(hist) > reset_hours:
                hist.pop(0)
            if s > 0 and len(hist) == reset_hours and np.median(hist) < 1.0:
                s, start = 0.0, -1          # back to normal for a day (repaired): start over
            ns = max(0.0, s + zi - k)
            if s == 0.0 and ns > 0.0:
                start = i
            if ns == 0.0:
                start = -1
            s = ns
        S[i] = s
        onset[i] = start
    return S, onset


def fit_trend(tt, yy, base, sgn, kind: str | None = None) -> dict:
    """Exponential y = a + sgn * c * exp(r t) (P-F curve, the usual wear model), fitted by least squares on the
    original scale (a log fit over-weights the noisy early points); straight line only when the exponential
    cannot be fitted or is clearly worse (>30 % more squared error). A fixed preference stops the estimate
    jumping between two similar models from one hour to the next. r2 is returned so a poor fit is visible."""
    from scipy.optimize import curve_fit
    fits = []
    sst = float(np.sum((yy - yy.mean()) ** 2)) or 1e-12
    if kind in (None, "linear"):
        A = np.column_stack([np.ones_like(tt), tt])
        (a, b), *_ = np.linalg.lstsq(A, yy, rcond=None)
        sse = float(np.sum((A @ [a, b] - yy) ** 2))
        fits.append({"kind": "linear", "a": float(a), "b": float(b), "sse": sse, "r2": 1 - sse / sst})
    if kind in (None, "exp") and len(tt) >= 8:
        f_exp = lambda x, a, c, r: a + sgn * c * np.exp(r * x)
        c0 = max(sgn * (yy[-1] - base), 1e-6)
        try:
            (a, c, r), _ = curve_fit(f_exp, tt, yy, p0=[base, c0, 0.2],
                                     bounds=([-np.inf, 1e-9, 1e-4], [np.inf, np.inf, 5.0]), maxfev=2000)
            sse = float(np.sum((f_exp(tt, a, c, r) - yy) ** 2))
            fits.append({"kind": "exp", "a": float(a), "c": float(c), "r": float(r), "sse": sse, "r2": 1 - sse / sst})
        except (RuntimeError, ValueError):
            pass
    if not fits:
        best = {"kind": "linear", "a": float(np.mean(yy)), "b": 0.0, "sse": 0.0, "r2": 0.0}
    else:
        ex = [f for f in fits if f["kind"] == "exp"]
        li = [f for f in fits if f["kind"] == "linear"]
        best = ex[0] if ex and (not li or ex[0]["sse"] <= 1.3 * li[0]["sse"]) else (li[0] if li else fits[0])
    best["sgn"] = sgn
    return best


def predict(fit, tt, base=None, sgn=None):
    sgn = fit.get("sgn", 1.0) if sgn is None else sgn
    if fit["kind"] == "linear":
        return fit["a"] + fit["b"] * np.asarray(tt)
    return fit["a"] + sgn * fit["c"] * np.exp(fit["r"] * np.asarray(tt))


def crossing(fit, thr, base=None, sgn=None) -> float | None:
    """Days from now until the fitted curve reaches the threshold (None if it never does / moves away)."""
    sgn = fit.get("sgn", 1.0) if sgn is None else sgn
    if fit["kind"] == "linear":
        if sgn * fit["b"] <= 1e-12:
            return None
        x = (thr - fit["a"]) / fit["b"]
    else:
        d = sgn * (thr - fit["a"])
        if fit["r"] <= 1e-9 or d <= 0 or fit["c"] <= 0:
            return None
        x = np.log(d / fit["c"]) / fit["r"]
    return float(max(x, 0.0)) if x < 3650 else None


def to_json(res: dict) -> dict:
    return {k: v for k, v in res.items()}
