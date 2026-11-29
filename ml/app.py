"""ML worker HTTP API (FastAPI). Stateless: the historian app sends data and stores the returned models (plain JSON)
in its own database, versioned and signed. Nothing here touches a database, a machine or the disk.

  uvicorn ml.app:app --host 127.0.0.1 --port 8133

Common input: {"t": [epoch seconds], "tags": {"name": [values or null]}, "running": [0/1] (optional)}.
"""
from __future__ import annotations

import math

import numpy as np
from fastapi import Body, FastAPI, HTTPException

from . import golden, importance, mspc, pdm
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
        r = pdm.analyze(t, tags[sig], series=ser, **opts)
    except ValueError as e:
        _fail(e)
    days = float(b.get("series_days", 30))
    m = ser["grid"] >= ser["grid"][-1] - days * 86400
    r["series"] = {"t": ser["grid"][m], "value": ser["y"][m]}
    if r.get("fit"):
        tt = (ser["grid"][m] - r["now"]) / 86400
        future = np.arange(0, min(60.0, (r["rul_days"] or 14) * 1.5 + 1), 0.25)
        r["curve"] = {"t": np.concatenate([ser["grid"][m][tt >= (r["onset"] - r["now"]) / 86400], r["now"] + future * 86400]),
                      "value": np.concatenate([pdm.predict(r["fit"], tt[tt >= (r["onset"] - r["now"]) / 86400]),
                                               pdm.predict(r["fit"], future)])}
    return _clean(r)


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


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8133)
