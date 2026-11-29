"""Predictive maintenance: degradation trend and remaining useful life (RUL) for one signal.

Steps (each one is shown to the engineer):
  1. Hourly robust values (median of the steady running samples; or the coefficient of variation for "scatter"
     signals).
  2. Optional load correction: regress the signal on operating covariates (e.g. ejection force on compression force)
     in the baseline period and keep the residual, so a heavier product does not look like wear (log-log when all
     values are positive: the load effect is proportional).
  3. Baseline = median and robust sd (1.4826 x MAD) over a chosen good period.
  4. Onset: one-sided CUSUM on the robust z-score (k = 0.5 sd, h = 10 sd-hours); it resets when the last 24 h
     are back to normal (after a repair).
  5. After onset: fit three wear shapes (straight line, exponential P-F curve, power curve from a start time). Those
     that fit about as well as the best are all plausible; the middle of their threshold crossings is the RUL. The
     range = 10-90 % of a block bootstrap, widened to the other plausible shapes (early on they differ by days).
     Before 10 % of the way: no estimate, only the time to the threshold at the current rate (labelled as such).
  6. Sensor check first: a flatlined or spiking sensor gives "sensor suspect" instead of a maintenance warning.
Status: normal | watch (degrading, crossing far or unknown) | warn (RUL <= warn_days) | alarm (RUL <= alarm_days or
already over the threshold) | sensor_suspect | insufficient_data.
"""
from __future__ import annotations

import numpy as np

from .features import resample, running_windows

H = 3600.0
DAY = 86400.0


def steady(running, n=None):
    """Samples taken while the machine runs steadily: running, and so were the samples just before and after (a
    10-minute mean that straddles a start or stop is part zero and would look like a spike or a dip)."""
    if running is None:
        return np.ones(n, bool)
    r = np.asarray(running, float) > 0.5
    s = r.copy()
    s[1:] &= r[:-1]
    s[:-1] &= r[1:]
    return s


def hourly(t, v, running=None, stat="median", step=H, t0=None, t1=None):
    """Hourly robust value of the steady running samples; an hour with less than half of it running is left out."""
    t = np.asarray(t, float)
    v = np.where(steady(running, len(t)), np.asarray(v, float), np.nan)
    grid, r = resample(t, {"v": v}, step, t0, t1, how="median" if stat == "median" else "mean")
    if stat == "cv":
        _, s = resample(t, {"v": v}, step, grid[0], grid[-1] + step, how="std")
        with np.errstate(invalid="ignore", divide="ignore"):
            r["v"] = s["v"] / np.abs(r["v"])
    run = running_windows(t, running, step, grid, min_frac=0.5, settle=0)
    return grid, np.where(run, r["v"], np.nan)


def sensor_check(t, v, running=None, window=6 * H) -> str | None:
    """Look at the most recent `window` of raw data. Returns a reason string if the sensor looks broken."""
    t, v = np.asarray(t, float), np.asarray(v, float)
    m = (t >= t[-1] - window) & np.isfinite(v) & steady(running, len(t))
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
    if not baseline and bm.sum() < 24:
        # too few running hours in the baseline days (a batch machine stops for changeovers and cleaning): the
        # baseline runs on until it holds 24 running hours
        fin = np.nonzero((grid >= b0) & np.isfinite(y))[0]
        if len(fin) >= 24:
            b1 = float(grid[fin[23]] + H)
            bm = (grid >= b0) & (grid < b1) & np.isfinite(y)
    if bm.sum() < 24 or now < b1:
        return out
    # load correction fitted on the baseline only
    if series.get("cov") is not None:
        yc, info = load_correct(y, series["cov"][upto], bm)
        if info:
            y = yc
            out["correction"] = {**info, "covariates": series["cov_names"]}
            out["_corrected"] = y          # the series the trend is fitted on (shown instead of the raw one)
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
    if thr is not None:                    # share of the way from normal to the threshold (the 10 % gate below)
        out["progress"] = float(sgn * (current - med) / max(sgn * (thr - med), 1e-12))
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
    pm = (grid >= b0) & (np.arange(len(grid)) < o) & np.isfinite(y)
    pre = ((grid[pm] - now) / DAY, y[pm])
    fit = fit_trend(tt, yy, med, sgn, pre=pre, thr=thr)
    out["fit"] = fit
    if thr is None:
        out["status"] = "watch"
        return out
    if sgn * (current - thr) >= 0:
        out["status"] = "alarm"
        out["rul_days"] = 0.0
        out["rul_range_days"] = [0.0, 0.0]
        return out
    # RUL = crossing of the fit at now; the fits at -6 h, -12 h, -18 h steady the status (and the early bound below)
    ruls = []
    for back in (0.0, 0.25, 0.5, 0.75):
        mk = tt <= -back + 1e-9
        if mk.sum() >= 12:
            c = crossing(fit_trend(tt[mk], yy[mk], med, sgn, pre=pre, thr=thr), thr, med, sgn)
            ruls.append(np.inf if c is None else c)   # crossing is already in days from now
    # Too early for a remaining-life estimate until the signal has clearly moved (6 sd) for at least a day, the fit
    # explains the trend (r2 >= 0.6) and it is 10 % of the way to the threshold: before that a curve fitted to a short
    # stretch extrapolates any bend in it far too steeply (tried: 5 % gave 2.4 days for a filter 11 days from its
    # limit). What is known is the CURRENT RATE: the straight line through the last 24 h, given as "at the current
    # rate about N days (sooner if the wear speeds up)". It is not a prediction: wear usually speeds up.
    moved = sgn * (current - med) / sd
    progress = sgn * (current - med) / max(sgn * (thr - med), 1e-12)
    if moved < 6 or progress < 0.1 or fit.get("r2", 0) < 0.6 or (grid[i_now] - grid[o]) < DAY:
        out["status"] = "watch"
        out["note"] = "degrading, too early for a time estimate"
        rate = rate_time(tt, yy, thr, current, sgn)
        if moved >= 6 and (grid[i_now] - grid[o]) >= 0.5 * DAY and rate is not None:
            out["rate_days"] = round(rate, 2)
            out["note"] = "degrading; at the current rate about %s to the threshold (sooner if the wear speeds up)" % (
                f"{rate:.0f} days" if rate >= 2 else f"{rate * 24:.0f} h")
        return out
    # The estimate is the crossing of the CURRENT fit (the curve the screen draws), so number and chart agree; the fits
    # at -6/-12/-18 h only steady the status: it is "alarm"/"warn" when their median says so too.
    rul = float(ruls[0]) if ruls else None
    rul_med = float(np.median(ruls)) if ruls else None
    rul = None if rul is None or not np.isfinite(rul) else max(rul, 0.0)
    boots = boot_crossings(fit, tt, yy, med, sgn, thr, pre, n_boot, seed) if rul is not None and n_boot else []
    out["rul_days"] = None if rul is None else round(float(rul), 2)
    if boots:
        lo, hi = np.percentile(boots, [10, 90])
        if rul is not None:                            # the range always contains the estimate it is shown with
            lo, hi = min(lo, rul), max(hi, rul)
        pl = fit.get("plausible") or []                # and the other wear shapes that fit as well (model uncertainty)
        if pl:
            lo = min([lo] + [c for c in pl if c is not None])
            hi = np.inf if any(c is None for c in pl) else max([hi] + pl)
        # a speeding-up curve fitted across a bend (slow rise, then faster) can be far too steep for a while; the time
        # at the current rate is the longest a speeding-up wear can take, so the range reaches up to it
        rate = rate_time(tt, yy, thr, current, sgn) if fit["kind"] != "linear" else None
        if rate is not None:
            hi = max(hi, rate)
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


def load_correct(y, C, fit):
    """Take the operating load out of the signal: regress it on the covariates over the `fit` hours and remove the
    load part, keeping the level of the fit hours. Multiplicative (log-log, y ~ C^b) when signal and covariates are
    all positive, as for forces and currents (a heavier tablet needs proportionally more force, worn or not);
    additive otherwise. Returns (corrected y, info) or (y, None) when there is too little to fit."""
    y = np.asarray(y, float)
    C = np.asarray(C, float)
    okc = np.asarray(fit, bool) & np.isfinite(y) & np.all(np.isfinite(C), axis=1)
    if okc.sum() < 24:
        return y, None
    allc = np.all(np.isfinite(C), axis=1)
    mult = bool(np.all(y[np.isfinite(y)] > 0) and np.all(C[allc] > 0))
    with np.errstate(divide="ignore", invalid="ignore"):
        Y, X = (np.log(y), np.log(C)) if mult else (y, C)
    A = np.column_stack([np.ones(okc.sum()), X[okc]])
    beta, *_ = np.linalg.lstsq(A, Y[okc], rcond=None)
    load = np.nan_to_num(X) @ beta[1:]
    ref = float(np.mean(load[okc]))
    out = Y - (load - ref)
    out = np.exp(out) if mult else out
    out[~allc] = np.nan
    return out, {"coef": beta.tolist(), "kind": "multiplicative" if mult else "additive"}


def rate_time(tt, yy, thr, current, sgn) -> float | None:
    """Days to the threshold at the current rate: the straight line through the last 24 h (None if not rising)."""
    last = tt >= -1.0
    if thr is None or last.sum() < 12:
        return None
    slope = float(np.polyfit(tt[last], yy[last], 1)[0])
    if sgn * slope <= 0:
        return None
    rate = sgn * (thr - current) / (sgn * slope)
    return float(rate) if 0 < rate < 3650 else None


def boot_crossings(fit, tt, yy, base, sgn, thr, pre=None, n=200, seed=0) -> list[float]:
    """Moving-block bootstrap (24 h blocks) of the threshold crossing: plant residuals are autocorrelated, and
    resampling single hours would make the range look far tighter than it really is. inf = never crosses."""
    rng = np.random.default_rng(seed)
    fitted = predict(fit, tt, base)
    resid = yy - fitted
    blk = min(24, len(resid))
    out = []
    for _ in range(n):
        starts = rng.integers(0, len(resid) - blk + 1, int(np.ceil(len(resid) / blk)))
        yb = fitted + np.concatenate([resid[s0:s0 + blk] for s0 in starts])[:len(resid)]
        c = crossing(fit_trend(tt, yb, base, sgn, kind=fit["kind"], pre=pre, init=fit), thr, base, sgn)
        out.append(np.inf if c is None else c)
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


def fit_trend(tt, yy, base, sgn, kind: str | None = None, pre: tuple | None = None, thr: float | None = None,
              init: dict | None = None) -> dict:
    """Wear curve after the onset, three shapes (each is a usual degradation path):
      linear       y = a + b t
      exp          y = a + sgn * c * exp(r t)            (P-F curve, e.g. bearing vibration)
      power        y = base + sgn * c * (t - t0)^p, p 1-4  (flat, then growing from t0, e.g. punch or seal wear);
                   fitted on the hours since the baseline too (`pre`), which pins down where the growth starts
    Least squares on the original scale (a log fit over-weights the noisy early points). The shapes that fit about
    as well as the best (at most 30 % more squared error) are all plausible: early in the wear the data cannot tell
    them apart, and they can disagree by days. With a threshold the one whose crossing is the MIDDLE of the
    plausible ones is kept (not the most pessimistic, not the most optimistic), and fit["plausible"] lists all
    their crossings for the range. Without one, the curved shape with the smaller error unless the straight line is
    clearly better. r2 is returned so a poor fit is visible. `init` (a fit of the same kind) starts the search
    there: the bootstrap refits converge in a few steps instead of searching from scratch."""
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
            # rate at least 0.02/day (time constant <= 50 days): slower is a straight line over these windows, which
            # the linear shape covers, and an exponential fitted to a straight line never settles (c -> inf, r -> 0)
            p0 = [init["a"], init["c"], max(init["r"], 0.02 + 1e-6)] if init and init.get("kind") == "exp" else [base, c0, 0.2]
            (a, c, r), _ = curve_fit(f_exp, tt, yy, p0=p0,
                                     bounds=([-np.inf, 1e-9, 0.02], [np.inf, np.inf, 5.0]), maxfev=2000 if init is None else 300)
            sse = float(np.sum((f_exp(tt, a, c, r) - yy) ** 2))
            fits.append({"kind": "exp", "a": float(a), "c": float(c), "r": float(r), "sse": sse, "r2": 1 - sse / sst})
        except (RuntimeError, ValueError):
            pass
    if kind in (None, "power") and len(tt) >= 8:
        tp, yp = (np.concatenate([pre[0], tt]), np.concatenate([pre[1], yy])) if pre is not None and len(pre[0]) else (tt, yy)
        lo = float(tp[0]) - 1.0
        f_pow = lambda x, c, t0, p: base + sgn * c * np.maximum(x - t0, 0.0) ** p
        span = max(float(tt[-1] - tt[0]), 0.5)
        c0 = max(sgn * (yy[-1] - base), 1e-6) / span ** 1.5
        try:
            hi_t0 = float(tt[-1]) - 0.25
            p0 = ([init["c"], min(max(init["t0"], lo + 1e-6), hi_t0 - 1e-6), min(max(init["p"], 1.0 + 1e-6), 4.0 - 1e-6)]
                  if init and init.get("kind") == "power" else [c0, float(tt[0]), 1.5])
            (c, t0, p), _ = curve_fit(f_pow, tp, yp, p0=p0, bounds=([1e-12, lo, 1.0], [np.inf, hi_t0, 4.0]),
                                      maxfev=4000 if init is None else 300)
            sse = float(np.sum((f_pow(tt, c, t0, p) - yy) ** 2))
            fits.append({"kind": "power", "a": float(base), "c": float(c), "t0": float(t0), "p": float(p),
                         "sse": sse, "r2": 1 - sse / sst})
        except (RuntimeError, ValueError):
            pass
    if not fits:
        best = {"kind": "linear", "a": float(np.mean(yy)), "b": 0.0, "sse": 0.0, "r2": 0.0}
    else:
        for f in fits:
            f["sgn"] = sgn
        low = min(f["sse"] for f in fits)
        ok = [f for f in fits if f["sse"] <= 1.3 * low + 1e-12]
        if thr is not None and kind is None:
            cr = [(np.inf if (c := crossing(f, thr)) is None else c, f) for f in ok]
            cr.sort(key=lambda x: x[0])
            best = cr[(len(cr) - 1) // 2][1] if len(cr) != 2 else min(cr, key=lambda x: x[1]["sse"])[1]
            best["plausible"] = [None if not np.isfinite(c) else float(c) for c, _ in cr]
        else:
            curved = sorted((f for f in fits if f["kind"] != "linear"), key=lambda f: f["sse"])
            li = [f for f in fits if f["kind"] == "linear"]
            best = curved[0] if curved and (not li or curved[0]["sse"] <= 1.3 * li[0]["sse"]) else (li[0] if li else fits[0])
    best["sgn"] = sgn
    return best


def predict(fit, tt, base=None, sgn=None):
    sgn = fit.get("sgn", 1.0) if sgn is None else sgn
    tt = np.asarray(tt, float)
    if fit["kind"] == "linear":
        return fit["a"] + fit["b"] * tt
    if fit["kind"] == "power":
        return fit["a"] + sgn * fit["c"] * np.maximum(tt - fit["t0"], 0.0) ** fit["p"]
    return fit["a"] + sgn * fit["c"] * np.exp(fit["r"] * tt)


def crossing(fit, thr, base=None, sgn=None) -> float | None:
    """Days from now until the fitted curve reaches the threshold (None if it never does / moves away)."""
    sgn = fit.get("sgn", 1.0) if sgn is None else sgn
    if fit["kind"] == "linear":
        if sgn * fit["b"] <= 1e-12:
            return None
        x = (thr - fit["a"]) / fit["b"]
    elif fit["kind"] == "power":
        d = sgn * (thr - fit["a"])
        if d <= 0 or fit["c"] <= 0:
            return None
        x = fit["t0"] + (d / fit["c"]) ** (1.0 / fit["p"])
    else:
        d = sgn * (thr - fit["a"])
        if fit["r"] <= 1e-9 or d <= 0 or fit["c"] <= 0:
            return None
        x = np.log(d / fit["c"]) / fit["r"]
    return float(max(x, 0.0)) if x < 3650 else None


def to_json(res: dict) -> dict:
    return {k: v for k, v in res.items()}
