"""Multivariate statistical process control (MSPC) with PCA, plus Isolation Forest as a second opinion.

Method (the pharma standard, as in SIMCA-online / Aspen ProMV):
  1. Standardise each tag on a known-good period (mean, std).
  2. PCA by SVD. Number of components a = smallest with >= `var_target` cumulative explained variance
     (bounded 1..n-1): simple to explain and stable.
  3. Hotelling T^2 (distance inside the model plane) with the F-distribution limit, and SPE / Q (distance off the
     model plane, "the correlation broke") with the Jackson-Mudholkar limit.
  4. Contributions per tag tell the operator which tag drove the alarm.
  5. Alarm = persistence (k of n windows over a limit), so single noisy points do not alarm.
Isolation Forest is fitted on the same standardised good data. Its trees are exported as plain arrays (JSON) and
scored here in numpy, so no pickles are ever stored.
"""
from __future__ import annotations

import numpy as np
from scipy import stats
from sklearn.ensemble import IsolationForest

from .features import episodes, k_of_n

EPS = 1e-9


def fit(X: np.ndarray, names: list[str], alpha: float = 0.99, var_target: float = 0.85, iforest: bool = True,
        seed: int = 0) -> dict:
    """Fit on good-period rows (NaN rows dropped). Returns a JSON-able model."""
    X = np.asarray(X, float)
    X = X[np.all(np.isfinite(X), axis=1)]
    n, m = X.shape
    if n < max(30, 3 * m):
        raise ValueError(f"need at least {max(30, 3 * m)} good rows, got {n}")
    mu = X.mean(0)
    sd = X.std(0, ddof=1)
    # a tag that never moves in the good period carries no information; a floor keeps it from exploding later
    sd_floor = np.maximum(sd, 1e-6 * np.maximum(np.abs(mu), 1.0))
    Z = (X - mu) / sd_floor
    _, s, vt = np.linalg.svd(Z, full_matrices=False)
    lam = s ** 2 / (n - 1)
    frac = np.cumsum(lam) / lam.sum()
    a = int(np.clip(np.searchsorted(frac, var_target) + 1, 1, max(1, m - 1)))
    P = vt[:a].T
    # T^2 limit (F-distribution, Tracy et al.)
    t2_lim = a * (n - 1) * (n + 1) / (n * (n - a)) * stats.f.ppf(alpha, a, n - a)
    # SPE limit (Jackson-Mudholkar) from the residual eigenvalues
    res = lam[a:]
    if res.size and res.sum() > EPS:
        th1, th2, th3 = res.sum(), (res ** 2).sum(), (res ** 3).sum()
        h0 = 1 - 2 * th1 * th3 / (3 * th2 ** 2)
        ca = stats.norm.ppf(alpha)
        spe_lim = th1 * (ca * np.sqrt(2 * th2 * h0 ** 2) / th1 + 1 + th2 * h0 * (h0 - 1) / th1 ** 2) ** (1 / h0)
    else:
        spe_lim = EPS
    T = Z @ P
    t2 = np.sum(T ** 2 / lam[:a], axis=1)
    spe = np.sum((Z - T @ P.T) ** 2, axis=1)
    model = {
        "kind": "pca_mspc", "names": list(names), "mean": mu.tolist(), "std": sd_floor.tolist(),
        "components": a, "loadings": P.tolist(), "eigenvalues": lam[:a].tolist(),
        "explained": float(frac[a - 1]), "alpha": alpha, "n_train": int(n),
        "t2_limit": float(t2_lim), "spe_limit": float(spe_lim),
        # how often the training data itself exceeds the theory limits (plant data is autocorrelated, so this is
        # usually above 1 - alpha; shown to the engineer so the limits are not taken on faith)
        "train_over_t2": float(np.mean(t2 > t2_lim)), "train_over_spe": float(np.mean(spe > spe_lim)),
    }
    if iforest:
        model["iforest"] = _iforest_fit(Z, seed)
    return model


def score(model: dict, X: np.ndarray) -> dict:
    """T^2, SPE, contributions (per row) and Isolation Forest scores. Rows with NaN give NaN."""
    X = np.asarray(X, float)
    mu, sd = np.asarray(model["mean"]), np.asarray(model["std"])
    P, lam = np.asarray(model["loadings"]), np.asarray(model["eigenvalues"])
    ok = np.all(np.isfinite(X), axis=1)
    Z = np.where(ok[:, None], (np.nan_to_num(X) - mu) / sd, np.nan)
    T = Z @ P
    t2 = np.sum(T ** 2 / lam, axis=1)
    E = Z - T @ P.T
    spe = np.sum(E ** 2, axis=1)
    # T^2 contribution of tag j: sum_a (t_a / lambda_a) * p_ja * z_j  (Nomikos; sums to T^2)
    c_t2 = (T / lam) @ P.T * Z
    c_spe = E ** 2
    out = {"t2": t2, "spe": spe, "c_t2": c_t2, "c_spe": c_spe, "ok": ok}
    if "iforest" in model:
        out["if_score"] = np.where(ok, _iforest_score(model["iforest"], np.nan_to_num(Z)), np.nan)
    return out


def alarms(model: dict, X: np.ndarray, grid: np.ndarray, step: float, k: int = 5, n: int = 10, use_if: bool = False,
           mask: np.ndarray | None = None, top: int = 3) -> dict:
    """Score rows and turn limit breaches into alarm episodes with the top contributing tags."""
    s = score(model, X)
    valid = s["ok"] if mask is None else (s["ok"] & mask)
    over_t2 = valid & (s["t2"] > model["t2_limit"])
    over_spe = valid & (s["spe"] > model["spe_limit"])
    flag = over_t2 | over_spe
    if use_if and "if_score" in s:
        flag = flag | (valid & (s["if_score"] > model["iforest"]["threshold"]))
    alarm = k_of_n(flag, k, n) & valid
    names = model["names"]
    eps = []
    for t0, t1, a, b in episodes(alarm, grid, step):
        seg = slice(max(0, a - n + 1), b + 1)
        # rank tags by mean share of the statistic that was over its limit in the episode
        use_spe = np.nanmean(over_spe[seg]) >= np.nanmean(over_t2[seg])
        c = s["c_spe"][seg] if use_spe else np.abs(s["c_t2"][seg])
        share = np.nanmean(c / np.maximum(np.nansum(c, axis=1, keepdims=True), EPS), axis=0)
        z = np.nanmean(((X[seg] - np.asarray(model["mean"])) / np.asarray(model["std"])), axis=0)
        order = np.argsort(-np.nan_to_num(share))[:top]
        eps.append({
            "start": t0, "end": t1, "statistic": "SPE" if use_spe else "T2",
            "max_t2": float(np.nanmax(s["t2"][seg])), "max_spe": float(np.nanmax(s["spe"][seg])),
            "top": [{"tag": names[j], "share": round(float(share[j]), 3),
                     "direction": "high" if z[j] > 0 else "low", "z": round(float(z[j]), 2)} for j in order],
            "reason": _reason(names, share, z, order, use_spe),
        })
    return {"scores": s, "flag": flag, "alarm": alarm, "episodes": eps}


def _reason(names, share, z, order, use_spe) -> str:
    parts = [f"{names[j]} {'high' if z[j] > 0 else 'low'} ({share[j] * 100:.0f}%)" for j in order[:2]]
    what = "the usual relation between tags broke" if use_spe else "values far from normal operation"
    return f"{what}: " + ", ".join(parts)


# ------------------------------------------------------------------------------------------- Isolation Forest
def _c(n):
    """Average path length of an unsuccessful BST search (Liu et al. 2008)."""
    n = np.asarray(n, float)
    big = 2 * (np.log(np.maximum(n - 1, 1.0)) + np.euler_gamma) - 2 * (n - 1) / np.maximum(n, 1.0)
    return np.where(n > 2, big, np.where(n == 2, 1.0, 0.0))


def _iforest_fit(Z: np.ndarray, seed: int, n_estimators: int = 100, max_samples: int = 256) -> dict:
    clf = IsolationForest(n_estimators=n_estimators, max_samples=min(max_samples, len(Z)), random_state=seed).fit(Z)
    trees = []
    for est, feats in zip(clf.estimators_, clf.estimators_features_):
        tr = est.tree_
        trees.append({"left": tr.children_left.tolist(), "right": tr.children_right.tolist(),
                      "feature": [int(feats[f]) if f >= 0 else -1 for f in tr.feature],
                      "threshold": tr.threshold.tolist(), "n": tr.n_node_samples.tolist()})
    model = {"trees": trees, "max_samples": int(clf.max_samples_)}
    # threshold = 99.5th percentile of the training scores: alarms only on the rarest 0.5 % of good-like points
    model["threshold"] = float(np.quantile(_iforest_score(model, Z), 0.995))
    return model


def _iforest_score(model: dict, Z: np.ndarray) -> np.ndarray:
    """Anomaly score in (0, 1): higher = more isolated (same as sklearn's -score_samples)."""
    depth_sum = np.zeros(len(Z))
    for tr in model["trees"]:
        left, right = np.asarray(tr["left"]), np.asarray(tr["right"])
        feat, thr, nn = np.asarray(tr["feature"]), np.asarray(tr["threshold"]), np.asarray(tr["n"])
        node = np.zeros(len(Z), dtype=np.int64)
        depth = np.zeros(len(Z))
        active = left[node] >= 0
        while active.any():
            idx = np.nonzero(active)[0]
            nd = node[idx]
            go_left = Z[idx, feat[nd]] <= thr[nd]
            node[idx] = np.where(go_left, left[nd], right[nd])
            depth[idx] += 1
            active = left[node] >= 0
        depth_sum += depth + _c(nn[node])
    return 2.0 ** (-(depth_sum / len(model["trees"])) / _c(model["max_samples"]))


def to_json(res: dict, grid: np.ndarray) -> dict:
    s = res["scores"]
    r = lambda a: [None if not np.isfinite(x) else round(float(x), 4) for x in a]
    out = {"t": grid.tolist(), "t2": r(s["t2"]), "spe": r(s["spe"]), "alarm": res["alarm"].astype(int).tolist(),
           "episodes": res["episodes"]}
    if "if_score" in s:
        out["if_score"] = r(s["if_score"])
    return out
