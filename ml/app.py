"""ML worker HTTP API (FastAPI). Stateless: the historian app sends data and stores the returned models (plain JSON)
in its own database, versioned and signed. Nothing here touches a database, a machine or the disk.

  uvicorn ml.app:app --host 127.0.0.1 --port 8133

Common input: {"t": [epoch seconds], "tags": {"name": [values or null]}, "running": [0/1] (optional)}.
"""
from __future__ import annotations

import math

import numpy as np
from fastapi import Body, FastAPI, HTTPException

from . import golden, importance, mspc, pdm, soft, spc
from .features import causal_baseline, matrix, resample, running_windows

app = FastAPI(title="Historian ML worker", version="1.0")
VERSION = "1.0"


def _arr(x):
    return np.asarray([np.nan if v is None else v for v in x], dtype=float)


def _inputs(b: dict):
    try:
        t = _arr(b["t"])
        tags = {k: _arr(v) for k, v in b["tags"].items()}
    except (KeyError, TypeError) as e:
        raise HTTPException(422, f"need t and tags: {e}")
    if any(len(v) != len(t) for v in tags.values()):
        raise HTTPException(422, "every tag needs one value per time")
    if len(t) == 0:
        raise HTTPException(422, "no data")
    order = np.argsort(t, kind="stable")
    t = t[order]
    tags = {k: v[order] for k, v in tags.items()}
    run = _arr(b["running"])[order] if b.get("running") is not None else None
    return t, tags, run


def _clean(o):
    """JSON-safe: numpy -> python, NaN/inf -> null."""
    if isinstance(o, dict):
        return {k: _clean(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_clean(v) for v in o]
    if isinstance(o, np.ndarray):
        return _clean(o.tolist())
    if isinstance(o, (np.floating, float)):
        f = float(o)
        return None if math.isnan(f) or math.isinf(f) else f
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, np.bool_):
        return bool(o)
    return o


def _fail(e: Exception):
    raise HTTPException(422, str(e))


@app.get("/health")
def health():
    return {"ok": True, "version": VERSION}


@app.post("/importance")
def importance_ep(b: dict = Body(...)):
    t, tags, run = _inputs(b)
    try:
        r = importance.rank(t, tags, b.get("events") or [], run, float(b.get("step", 300)), float(b.get("horizon", 1800)),
                            int(b.get("top", 10)))
    except ValueError as e:
        _fail(e)
    return _clean(r)


def _mspc_matrix(b, t, tags, run, names, step):
    grid, r = resample(t, {n: tags[n] for n in names}, step)
    ok = running_windows(t, run, step, grid, settle=int(b.get("settle", 2)))
    X = matrix(r, names)
    groups = None
    if b.get("groups") is not None:   # one label per input sample, e.g. the product; the window takes the last one
        g = np.asarray(b["groups"], dtype=object)[np.argsort(_arr(b["t"]), kind="stable")]
        idx = np.clip(np.searchsorted(t, grid + step, side="left") - 1, 0, len(t) - 1)
        groups = g[idx]
    dd = int(b.get("detrend_days", 0))
    if dd:
        X = X - causal_baseline(grid, X, ok, dd, groups)
    return grid, X, ok, groups


@app.post("/mspc/fit")
def mspc_fit(b: dict = Body(...)):
    t, tags, run = _inputs(b)
    names = b.get("names") or list(tags)
    step = float(b.get("step", 300))
    grid, X, ok, groups = _mspc_matrix(b, t, tags, run, names, step)
    good = np.ones(len(grid), bool)
    if b.get("good"):
        g0, g1 = b["good"]
        good = (grid >= g0) & (grid < g1)
    for s, e in b.get("exclude") or []:          # periods the engineer marked as not normal
        good &= ~((grid + step > s) & (grid < e))
    try:
        models = {}
        for g in ([None] if groups is None else sorted({x for x in groups[ok & good] if x})):
            sel = ok & good & (True if g is None else (groups == g))
            models["all" if g is None else str(g)] = mspc.fit(X[sel], names, float(b.get("alpha", 0.99)),
                                                              float(b.get("var_target", 0.85)))
    except ValueError as e:
        _fail(e)
    return _clean({"kind": "mspc_set", "version": VERSION, "step": step, "names": names,
                   "detrend_days": int(b.get("detrend_days", 0)), "settle": int(b.get("settle", 2)),
                   "grouped": groups is not None, "models": models})


@app.post("/mspc/score")
def mspc_score(b: dict = Body(...)):
    ms = b.get("model") or {}
    if ms.get("kind") != "mspc_set":
        raise HTTPException(422, "model must be an mspc_set from /mspc/fit")
    t, tags, run = _inputs(b)
    b = {**b, "detrend_days": ms["detrend_days"], "settle": ms["settle"]}
    step = ms["step"]
    grid, X, ok, groups = _mspc_matrix(b, t, tags, run, ms["names"], step)
    k, n = int(b.get("k", 3)), int(b.get("n", 6))
    since = float(b.get("since", grid[0]))      # detrending needs history before the period to score
    t2 = np.full(len(grid), np.nan)
    spe = np.full(len(grid), np.nan)
    alarm = np.zeros(len(grid), bool)
    eps = []
    for g, model in ms["models"].items():
        mask = ok & (grid >= since) & (True if not ms["grouped"] else (groups == g))
        if not mask.any():
            continue
        res = mspc.alarms(model, X, grid, step, k, n, use_if=bool(b.get("use_iforest", False)), mask=mask)
        t2[mask], spe[mask] = res["scores"]["t2"][mask], res["scores"]["spe"][mask]
        alarm |= res["alarm"]
        for e in res["episodes"]:
            e["group"] = g
        eps += res["episodes"]
        # contributions for the last scored window (the "why now" bar chart)
    keep = grid >= since
    first = next(iter(ms["models"].values()))
    out = {"t": grid[keep], "t2": t2[keep], "spe": spe[keep], "alarm": alarm[keep].astype(int),
           "t2_limit": {g: m["t2_limit"] for g, m in ms["models"].items()},
           "spe_limit": {g: m["spe_limit"] for g, m in ms["models"].items()},
           "episodes": sorted(eps, key=lambda e: e["start"]), "names": first["names"]}
    if b.get("contributions_at") is not None:
        i = int(np.clip(np.searchsorted(grid, float(b["contributions_at"]), side="right") - 1, 0, len(grid) - 1))
        g = str(groups[i]) if ms["grouped"] else "all"
        if g in ms["models"]:
            s = mspc.score(ms["models"][g], X[i:i + 1])
            out["contributions"] = {"t": grid[i], "group": g, "t2": s["c_t2"][0], "spe": s["c_spe"][0]}
    return _clean(out)


def _last_step_down(grid, y, up=True, win=12):
    """Time of the last repair-like step (12 h median after vs before; drop > 25 % of the range and > 5 robust sd):
    the hour of the biggest drop in the last run of hours that pass."""
    y = np.asarray(y, float)
    ok = np.isfinite(y)
    if ok.sum() < 3 * win:
        return None
    rng = np.nanpercentile(y, 99) - np.nanpercentile(y, 1)
    if not np.isfinite(rng) or rng <= 0:
        return None
    best, best_drop, prev = None, 0.0, -10
    for i in range(win, len(y) - win):
        a, b = y[i - win:i], y[i:i + win]
        if np.isfinite(a).sum() < win // 2 or np.isfinite(b).sum() < win // 2:
            continue
        ma, mb = np.nanmedian(a), np.nanmedian(b)
        sd = 1.4826 * np.nanmedian(np.abs(b - mb)) + 1e-9
        drop = (ma - mb) if up else (mb - ma)
        if drop > 0.25 * rng and drop > 5 * sd:
            if i - prev > win or drop > best_drop:      # a new step, or a bigger drop within the same one
                best, best_drop = i, drop
            prev = i
    if best is None:
        return None
    # pin the hour: the split of the 24 h around it that best fits two flat levels (the window medians above only
    # place it within a few hours, and hours of the old part in the new baseline would spoil it)
    lo, hi = max(0, best - win), min(len(y), best + win)
    w = y[lo:hi]
    sse = []
    for j in range(2, len(w) - 1):
        a, b = w[:j][np.isfinite(w[:j])], w[j:][np.isfinite(w[j:])]
        sse.append(np.inf if len(a) < 2 or len(b) < 2 else float(np.sum((a - a.mean()) ** 2) + np.sum((b - b.mean()) ** 2)))
    j = 2 + int(np.argmin(sse)) if sse and np.isfinite(min(sse)) else best - lo
    return float(grid[lo + j])


def _load_corrected(ser):
    """The signal with the operating load taken out over the whole window, so a product change (a lighter tablet
    needs less force) does not look like a part change."""
    if ser.get("cov") is None:
        return ser["y"]
    return pdm.load_correct(ser["y"], ser["cov"], np.ones(len(ser["y"]), bool))[0]


def forecast_curve(r: dict, grid, ys) -> dict | None:
    """The trend + forecast line the screen draws, from the SAME estimate as the text next to it:
      - remaining-life estimate (rul_days): the fitted wear curve, forecast up to 1.5 x the remaining life;
      - too early, time at the current rate only (rate_days): the straight line at that rate, reaching the threshold
        exactly at rate_days (a curve here would cross much earlier than the text says);
      - too early, no rate: the fitted curve over the data only, no forecast (no time is claimed)."""
    if not r.get("fit"):
        return None
    thr = r.get("threshold")
    now = r["now"]
    if r.get("rul_days") is None and r.get("rate_days") is not None and thr is not None and r.get("current") is not None:
        rate = float(r["rate_days"])
        cur = float(r["current"])
        slope = (thr - cur) / max(rate, 1e-9)
        tt = np.concatenate([np.arange(-1.0, 0.0, 0.25), np.arange(0.0, min(rate, 60.0), 0.25), [min(rate, 60.0)]])
        return {"t": now + tt * 86400, "value": cur + slope * tt}
    tt = (grid - now) / 86400
    past = tt >= (r["onset"] - now) / 86400 if r.get("onset") is not None else np.ones(len(tt), bool)
    # forecast only while it means something: with a remaining-life estimate, not once the threshold is passed, never
    # far past it (an exponential fit runs away), and at most 1.5 x the remaining life
    rul = r.get("rul_days")
    horizon = 0.0 if rul is None or rul == 0 else min(60.0, rul * 1.5 + 1)
    future = np.arange(0, horizon, 0.25) if horizon > 0 else np.zeros(0)
    curve = {"t": np.concatenate([grid[past], now + future * 86400]),
             "value": np.concatenate([pdm.predict(r["fit"], tt[past]), pdm.predict(r["fit"], future)])}
    ref = [abs(x) for x in ([thr] if thr is not None else []) + [float(np.nanmax(np.abs(ys))) if np.isfinite(ys).any() else 1.0]]
    cap = 1.25 * max(ref)
    keep = np.abs(np.asarray(curve["value"], float)) <= cap
    return {"t": np.asarray(curve["t"])[keep], "value": np.asarray(curve["value"])[keep]}


@app.post("/pdm")
def pdm_ep(b: dict = Body(...)):
    t, tags, run = _inputs(b)
    sig = b.get("signal") or next(iter(tags))
    if sig not in tags:
        raise HTTPException(422, f"signal {sig} not in tags")
    cov = {c: tags[c] for c in b.get("covariates") or []}
    opts = {k: b[k] for k in ("threshold", "threshold_rel", "direction", "baseline_days", "stat", "warn_days",
                              "alarm_days", "now") if b.get(k) is not None}
    if b.get("baseline"):
        opts["baseline"] = tuple(b["baseline"])
    try:
        ser = pdm.prepare(t, tags[sig], run, cov or None, opts.get("stat", "median"))
        # A part replaced: the signal steps DOWN and stays down. Wear is fitted only after the last such step, so a
        # fresh part is not reported as "degrading" because of the old part's wear curve.
        reset = _last_step_down(ser["grid"], _load_corrected(ser), up=opts.get("direction", "up") == "up")
        if b.get("reset_after") is not None:          # a part change recorded by a person
            reset = max(float(b["reset_after"]), reset or 0.0)
        if reset is not None:
            keep = t >= reset
            t, run = t[keep], (run[keep] if run is not None else None)
            tags = {k: v[keep] for k, v in tags.items()}
            cov = {c: tags[c] for c in cov}
            ser = pdm.prepare(t, tags[sig], run, cov or None, opts.get("stat", "median"))
            # baseline = the first day on the new part (the known good state; runs on until it holds 24 running
            # hours); a longer one would take in the wear of the new part as "normal"
            opts.setdefault("baseline_days", 1.0)
        r = pdm.analyze(t, tags[sig], series=ser, **opts)
        r["reset_at"] = reset
    except ValueError as e:
        _fail(e)
    days = float(b.get("series_days", 30))
    m = ser["grid"] >= ser["grid"][-1] - days * 86400
    shown = np.asarray(ser["y"], float).copy()
    corr = r.pop("_corrected", None)       # load-corrected values: what the trend, threshold and "current" refer to
    if corr is not None:
        shown[:len(corr)] = corr
    r["series"] = {"t": ser["grid"][m], "value": shown[m]}
    r["series_corrected"] = corr is not None
    curve = forecast_curve(r, ser["grid"][m], np.asarray(ser["y"][m], float))
    if curve is not None:
        r["curve"] = curve
    return _clean(r)


@app.post("/spc/cusum")
def spc_cusum(b: dict = Body(...)):
    """Two-sided tabular CUSUM over a dense series (A3). Input: {t?: [...], v: [values]} with optional target/k/h;
    defaults target = mean, k = 0.5*sigma, h = 5*sigma from the finite values. Information only; signs nothing."""
    try:
        v = _arr(b["v"]) if b.get("v") is not None else _arr(b["values"])
    except (KeyError, TypeError) as e:
        raise HTTPException(422, f"need v (values): {e}")
    if len(v) == 0:
        raise HTTPException(422, "no data")
    fin = v[np.isfinite(v)]
    if len(fin) == 0:
        raise HTTPException(422, "no finite values")
    sigma = float(np.std(fin, ddof=1)) if len(fin) > 1 else 0.0
    target = float(b["target"]) if b.get("target") is not None else float(np.mean(fin))
    k = float(b["k"]) if b.get("k") is not None else 0.5 * sigma
    h = float(b["h"]) if b.get("h") is not None else 5.0 * sigma
    r = spc.cusum(v, target, k, h)
    out = {**r, "sigma": sigma}
    if b.get("t") is not None:
        t = _arr(b["t"])
        if len(t) == len(v):
            out["t"] = t
            if r["first_ooc"] is not None:
                out["first_ooc_t"] = float(t[r["first_ooc"]])
    return _clean(out)


@app.post("/golden/fit")
def golden_fit(b: dict = Body(...)):
    t, tags, run = _inputs(b)
    names = b.get("names") or list(tags)
    batches = b.get("batches") or []
    ids = set(b.get("best") or [])
    if not ids and b.get("quality"):            # lower is better (e.g. reject rate); take the best 40 %, at least 3
        q = sorted(b["quality"].items(), key=lambda kv: kv[1])
        ids = {k for k, _ in q[:max(3, int(0.4 * len(q)))]}
    if not ids:
        raise HTTPException(422, "give best (batch ids) or quality (batch id -> lower is better)")
    profs = {x["id"]: golden.profile(t, {n: tags[n] for n in names}, x["start"], x["end"], run)
             for x in batches if x["id"] in ids}
    try:
        model = golden.fit(profs, names, float(b.get("k", 3.5)), float(b.get("band", 0.1)))
    except ValueError as e:
        _fail(e)
    return _clean(model)


@app.post("/golden/score")
def golden_score(b: dict = Body(...)):
    model = b.get("model") or {}
    if model.get("kind") != "golden_batch":
        raise HTTPException(422, "model must come from /golden/fit")
    t, tags, run = _inputs(b)
    end = b.get("end")
    prof = golden.profile(t, {n: tags[n] for n in model["names"]}, float(b["start"]), float(end if end else t[-1] + 1), run)
    try:
        r = golden.score(model, prof, partial=bool(b.get("partial", end is None)), min_out_frac=float(b.get("min_out_frac", 0.10)))
    except ValueError as e:
        _fail(e)
    return _clean(r)


@app.post("/soft/fit")
def soft_fit(b: dict = Body(...)):
    """Soft sensor (C6): PLS on per-batch running means of the tags -> a lab result. batches = [{id, start, end, y}]
    in time order; the data of all batches comes in one request (the worker cuts each batch out)."""
    t, tags, run = _inputs(b)
    names = [n for n in (b.get("names") or list(tags)) if n in tags]
    if not names:
        raise HTTPException(422, "no feature tags")
    rows, ys, ids, minutes = [], [], [], []
    for x in sorted(b.get("batches") or [], key=lambda x: x["start"]):
        if x.get("y") is None:
            continue
        f, n = soft.batch_features(t, tags, run, float(x["start"]), float(x["end"]), names)
        if n < soft.MIN_MINUTES:
            continue
        rows.append(f); ys.append(float(x["y"])); ids.append(str(x["id"])); minutes.append(n)
    if not rows:
        raise HTTPException(422, f"no batch has {soft.MIN_MINUTES} running minutes of data and a lab result")
    try:
        model = soft.fit(np.vstack(rows), ys, names, ids, b.get("spec"), float(b.get("holdout", 0.25)), float(b.get("alpha", 0.9)))
    except ValueError as e:
        _fail(e)
    model["batch_minutes_median"] = float(np.median(minutes))
    return _clean(model)


@app.post("/soft/score")
def soft_score(b: dict = Body(...)):
    """Soft-sensor prediction for one batch (finished, or running: its minutes so far)."""
    model = b.get("model") or {}
    if model.get("kind") != "soft_sensor":
        raise HTTPException(422, "model must come from /soft/fit")
    t, tags, run = _inputs(b)
    names = model["names"]
    missing = [n for n in names if n not in tags]
    if missing:
        raise HTTPException(422, f"no data for {', '.join(missing)}")
    end = float(b["end"]) if b.get("end") else float(t[-1]) + 1
    f, n = soft.batch_features(t, tags, run, float(b["start"]), end, names)
    if n < soft.MIN_MINUTES:
        return {"pred": None, "minutes": n, "problem": f"less than {soft.MIN_MINUTES} running minutes so far"}
    try:
        r = soft.score(model, f)
    except ValueError as e:
        _fail(e)
    r["minutes"] = n
    return _clean(r)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8133)
