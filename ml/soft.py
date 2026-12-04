"""Soft sensor: predict a lab result of a batch (e.g. tablet hardness, dissolution, assay, LOD) from its process tags.

ADVISORY ONLY. A prediction is shown as "predicted, not a release result": it warns early, it never replaces the QC
result or the release decision.

Method (simple and explainable, the usual choice for process analytics in pharma):
  1. Features: per batch, the mean of each chosen tag over the running minutes of the batch (1-minute means; stops,
     changeovers and the first 3 minutes after a stop are left out). A running batch uses its minutes so far. A tag
     whose batch means hardly move (< 0.3 %, a set point like the turret speed) is left out.
  2. Model: PLS regression (partial least squares) on standardised features. PLS copes with tags that move together
     (force, weight and current all follow the powder density), where plain least squares would give wild weights.
     Number of components by blocked (chronological) 5-fold cross-validation: the smallest number within 2 % of the
     best error, so the model stays small.
  3. Honest validation: the LAST 25 % of the paired batches (in time) are held out, never seen by the fit or the
     component choice. Reported: RMSE, bias, R², skill against "always predict the average", coverage of the 90 %
     interval, and how often the in-spec / out-of-spec call agrees with the lab. The model is then refitted on all
     batches with the same settings.
  4. Interval: +/- the 90 % quantile of the absolute cross-validation errors (split-conformal style, with the
     finite-sample correction), so the width is what the model really achieved, not a textbook formula.
  5. Applicability: Hotelling T² of the PLS scores (F-distribution limit) and SPE (distance off the PLS plane, Box's
     scaled chi-square limit), both 99 %. Outside = "outside the training range: not reliable", and no alert.
The model is plain JSON (means, scales, coefficients, weights, loadings, limits): no pickles.
"""
from __future__ import annotations

import math

import numpy as np
from scipy import stats
from sklearn.cross_decomposition import PLSRegression

from .features import resample

MIN_PAIRS = 15          # fewer paired batches: refuse to fit
MIN_MINUTES = 20        # a batch needs this many running minutes to be scored
SETTLE = 3              # running minutes after a stop that are left out (start-up)
FLAT = 0.003            # a tag whose batch means vary less than 0.3 % is a set point: left out (its scale would blow up)
PASS_R2 = 0.5           # held-out R² needed for "validation passed" (approval is refused below it)
PASS_COVERAGE = 0.75    # held-out share inside the 90 % interval needed (small test sets: some slack below 0.90)


def _hold(v: np.ndarray, limit: int = 360) -> np.ndarray:
    """Fills a minute with no value with the last value (at most `limit` minutes old): a historian stores a value
    when it changes by more than its deadband, so a steady tag has no new value in most minutes."""
    out = v.copy()
    last, age = np.nan, limit + 1
    for i, x in enumerate(out):
        if np.isfinite(x):
            last, age = x, 0
        else:
            age += 1
            if age <= limit:
                out[i] = last
    return out


def batch_features(t, tags: dict, running, start: float, end: float, names: list[str]) -> tuple[np.ndarray, int]:
    """Mean of each tag over the running minutes of [start, end) (1-minute means, a steady tag holds its last value).
    Returns (features, running minutes)."""
    t = np.asarray(t, float)
    before = t < start
    m = (t >= start) & (t < end)
    if not m.any() or not names:
        return np.full(len(names), np.nan), 0
    def held(v):
        v = np.asarray(v, float)
        grid, r = resample(t[m], {"v": v[m]}, 60.0, start, end)
        x = r["v"]
        prev = v[before][np.isfinite(v[before])]
        if prev.size and not np.isfinite(x[0]):
            x[0] = prev[-1]
        return _hold(x)
    cols = {n: held(tags[n]) for n in names}
    keep = np.ones(len(cols[names[0]]), bool)
    if running is not None:
        run = held((np.asarray(running, float) > 0.5).astype(float) * np.where(np.isfinite(np.asarray(running, float)), 1.0, np.nan)) >= 0.999
        # start-up minutes after a stop (speed and force still ramping) are left out: SETTLE minutes running before
        # (the batch's own first minutes are a start-up too)
        keep = run.copy()
        keep[:SETTLE] = False
        for k in range(1, SETTLE + 1):
            keep[k:] &= run[:-k]
    for n in names:
        keep &= np.isfinite(cols[n])
    k = int(keep.sum())
    if k == 0:
        return np.full(len(names), np.nan), 0
    return np.array([float(np.mean(cols[n][keep])) for n in names]), k


def _pls(X, y, a):
    m = PLSRegression(n_components=a, scale=True)
    m.fit(X, y)
    return m


def _predict(m, X):
    return np.asarray(m.predict(X), float).reshape(-1)


def _folds(n, k=5):
    k = max(2, min(k, n // 3))
    edges = np.linspace(0, n, k + 1).astype(int)
    return [np.arange(edges[i], edges[i + 1]) for i in range(k)]


def cv_residuals(X, y, a):
    """Blocked (chronological) k-fold: each block predicted by a model fitted on the others."""
    r = np.full(len(y), np.nan)
    for te in _folds(len(y)):
        tr = np.setdiff1d(np.arange(len(y)), te)
        r[te] = y[te] - _predict(_pls(X[tr], y[tr], a), X[te])
    return r


def choose_components(X, y, max_comp=4):
    top = int(max(1, min(max_comp, X.shape[1], len(y) // 3 - 1)))
    rmse = []
    for a in range(1, top + 1):
        r = cv_residuals(X, y, a)
        rmse.append(float(np.sqrt(np.mean(r ** 2))))
    best = min(rmse)
    a = next(i + 1 for i, v in enumerate(rmse) if v <= best * 1.02)
    return a, rmse


def conformal_halfwidth(res, alpha=0.9):
    r = np.sort(np.abs(np.asarray(res, float)[np.isfinite(res)]))
    n = len(r)
    k = min(n, int(math.ceil((n + 1) * alpha)))
    return float(r[k - 1])


def in_spec(v, lo, hi):
    return (lo is None or v >= lo) and (hi is None or v <= hi)


def _export(m, X, y, a, res_cv, names, alpha):
    x_mean, x_std = np.asarray(m._x_mean, float), np.asarray(m._x_std, float)
    W = np.asarray(m.x_rotations_, float)          # Z -> scores
    P = np.asarray(m.x_loadings_, float)           # scores -> Z
    Z = (X - x_mean) / x_std
    T = Z @ W
    s2 = T.var(axis=0, ddof=1)
    n = len(y)
    t2 = np.sum(T ** 2 / s2, axis=1)
    t2_lim = a * (n - 1) * (n + 1) / (n * (n - a)) * stats.f.ppf(0.99, a, n - a) if n > a else float("inf")
    spe = np.sum((Z - T @ P.T) ** 2, axis=1)
    mu, var = float(np.mean(spe)), float(np.var(spe, ddof=1))
    spe_lim = (var / (2 * mu)) * stats.chi2.ppf(0.99, 2 * mu * mu / var) if mu > 1e-12 and var > 1e-12 else 1e-9
    coef = np.asarray(m.coef_, float).reshape(-1)   # in original units: y = intercept + X @ coef
    intercept = float(np.mean(y) - x_mean @ coef)
    # check the exported linear form against sklearn's own prediction
    assert np.allclose(intercept + X @ coef, _predict(m, X), atol=1e-6 * (1 + np.abs(y).max()))
    vip = _vip(W, T, np.asarray(m.y_loadings_, float))
    return {"names": list(names), "components": int(a), "x_mean": x_mean, "x_std": x_std, "coef": coef, "intercept": intercept,
            "rotations": W, "loadings": P, "score_var": s2, "t2_limit": float(t2_lim), "spe_limit": float(spe_lim),
            "halfwidth": conformal_halfwidth(res_cv, alpha), "alpha": alpha, "vip": vip,
            "train_range": {"min": X.min(0), "max": X.max(0)}, "train_over_t2": float(np.mean(t2 > t2_lim)),
            "train_over_spe": float(np.mean(spe > spe_lim))}


def _vip(W, T, Q):
    """Variable importance in projection (Wold): > 1 = the tag matters more than average."""
    p, a = W.shape
    ss = np.sum(T ** 2, axis=0) * (Q.reshape(-1, a)[0] ** 2 if Q.size else np.ones(a))
    wn = W / np.maximum(np.linalg.norm(W, axis=0), 1e-12)
    return np.sqrt(p * (wn ** 2 @ ss) / max(ss.sum(), 1e-12))


def fit(X, y, names: list[str], ids=None, spec: dict | None = None, holdout: float = 0.25, alpha: float = 0.9, max_comp: int = 4) -> dict:
    """X: batches x features in time order, y: lab results. Returns the JSON-able model with its validation."""
    X, y = np.asarray(X, float), np.asarray(y, float)
    ids = list(ids) if ids is not None else [str(i) for i in range(len(y))]
    ok = np.all(np.isfinite(X), axis=1) & np.isfinite(y)
    X, y, ids = X[ok], y[ok], [i for i, k in zip(ids, ok) if k]
    n = len(y)
    if n < MIN_PAIRS:
        raise ValueError(f"need at least {MIN_PAIRS} batches with a lab result and process data, got {n}")
    keep = X.std(0) > FLAT * np.maximum(np.abs(X.mean(0)), 1e-6)
    if not keep.any():
        raise ValueError("the process tags do not move between batches: nothing to learn from")
    flat = [nm for nm, k in zip(names, keep) if not k]
    X, names = X[:, keep], [nm for nm, k in zip(names, keep) if k]
    lo, hi = (spec or {}).get("lo"), (spec or {}).get("hi")
    # 1. held-out validation: the last 25 % in time
    n_te = max(4, int(round(holdout * n)))
    tr, te = np.arange(n - n_te), np.arange(n - n_te, n)
    a_tr, _ = choose_components(X[tr], y[tr], max_comp)
    m_tr = _pls(X[tr], y[tr], a_tr)
    hw_tr = conformal_halfwidth(cv_residuals(X[tr], y[tr], a_tr), alpha)
    p_te = _predict(m_tr, X[te])
    err = y[te] - p_te
    rmse = float(np.sqrt(np.mean(err ** 2)))
    rmse_mean = float(np.sqrt(np.mean((y[te] - y[tr].mean()) ** 2)))
    sst = float(np.sum((y[te] - y[te].mean()) ** 2))
    r2 = 1 - float(np.sum(err ** 2)) / sst if sst > 0 else float("nan")
    cover = float(np.mean(np.abs(err) <= hw_tr))
    val = {"n_train": int(len(tr)), "n_test": int(n_te), "components": int(a_tr), "rmse": rmse, "bias": float(np.mean(-err)),
           "r2": r2, "rmse_if_average": rmse_mean, "skill": 1 - rmse / rmse_mean if rmse_mean > 0 else float("nan"),
           "halfwidth": hw_tr, "coverage": cover, "y_sd": float(np.std(y[te], ddof=1)) if n_te > 1 else float("nan"),
           "test": [{"id": ids[i], "y": float(y[i]), "pred": float(p)} for i, p in zip(te, p_te)]}
    if lo is not None or hi is not None:
        act = np.array([in_spec(v, lo, hi) for v in y[te]])
        prd = np.array([in_spec(v, lo, hi) for v in p_te])
        val["spec_agree"] = float(np.mean(act == prd))
        val["out_actual"] = int((~act).sum())
        val["out_caught"] = int((~act & ~prd).sum())
        val["false_out"] = int((act & ~prd).sum())
    val["passed"] = bool(n_te >= 4 and np.isfinite(r2) and r2 >= PASS_R2 and cover >= PASS_COVERAGE)
    val["rule"] = f"held-out R² >= {PASS_R2} and >= {int(PASS_COVERAGE * 100)} % of held-out batches inside the 90 % interval"
    # 2. final model on all batches, same way
    a, rmsecv = choose_components(X, y, max_comp)
    m = _pls(X, y, a)
    res = cv_residuals(X, y, a)
    out = _export(m, X, y, a, res, names, alpha)
    out.update({"kind": "soft_sensor", "version": "1.0", "n": int(n), "rmsecv": rmsecv, "validation": val,
                "spec": {"lo": lo, "hi": hi}, "y_mean": float(y.mean()), "y_sd": float(y.std(ddof=1)),
                "advisory": "predicted, not a release result", "left_out": flat})
    return out


def score(model: dict, x) -> dict:
    """Prediction, 90 % interval and applicability for one feature vector (dict by name or array in model order)."""
    names = model["names"]
    x = np.array([x.get(k, np.nan) for k in names], float) if isinstance(x, dict) else np.asarray(x, float)
    if not np.all(np.isfinite(x)):
        raise ValueError("a feature tag has no running data in this batch")
    mu, sd = np.asarray(model["x_mean"]), np.asarray(model["x_std"])
    coef = np.asarray(model["coef"])
    pred = float(model["intercept"] + x @ coef)
    z = (x - mu) / sd
    W, P = np.asarray(model["rotations"]), np.asarray(model["loadings"])
    T = z @ W
    t2 = float(np.sum(T ** 2 / np.asarray(model["score_var"])))
    spe = float(np.sum((z - T @ P.T) ** 2))
    inside = t2 <= model["t2_limit"] and spe <= model["spe_limit"]
    hw = float(model["halfwidth"])
    spec = model.get("spec") or {}
    lo, hi = spec.get("lo"), spec.get("hi")
    status = None
    if lo is not None or hi is not None:
        status = "in" if in_spec(pred, lo, hi) else "out"
        if status == "in" and not (in_spec(pred - hw, lo, hi) and in_spec(pred + hw, lo, hi)):
            status = "near"          # the prediction is in spec, the interval reaches past a limit
    contrib = coef * sd * z          # how far each tag moves the prediction from the average batch
    order = np.argsort(-np.abs(contrib))
    return {"pred": pred, "lo": pred - hw, "hi": pred + hw, "t2": t2, "spe": spe, "t2_limit": model["t2_limit"],
            "spe_limit": model["spe_limit"], "inside": bool(inside), "status": status,
            "contributions": [{"tag": names[i], "effect": float(contrib[i]), "value": float(x[i]), "mean": float(mu[i])} for i in order]}
