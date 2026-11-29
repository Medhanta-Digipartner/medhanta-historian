"""Important tags: "these N tags matter for this machine, and why".

Score per tag = three explainable parts, each 0..1:
  alive     - does the tag move at all while the machine runs? (flatlined or frozen tags score 0 and are reported)
  relation  - mutual information between the tag (level, change, scatter) and "an event is coming or going on"
  model     - permutation importance of the tag in a small gradient-boosted tree model that predicts the same
              target on later, unseen data (chronological split; the AUC is reported so a weak model is visible)
Events are stops, faults, quality losses: any list of {start, end}. A window is positive if it lies in
[start - horizon, end) and the machine is running (stopped windows are excluded: "speed is 0 during a stop"
is not a finding). Without events, ranking falls back to alive x share of variance in the main PCA components.
"""
from __future__ import annotations

import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.feature_selection import mutual_info_classif
from sklearn.metrics import roc_auc_score

from .features import interval_mask, resample, running_windows, transform

W_ALIVE, W_REL, W_MODEL = 0.15, 0.35, 0.50


def rank(t: np.ndarray, tags: dict[str, np.ndarray], events: list[dict] | None = None, running: np.ndarray | None = None,
         step: float = 300.0, horizon: float = 1800.0, top: int = 10, seed: int = 0, max_rows: int = 20000) -> dict:
    names = [n for n in tags if np.isfinite(np.asarray(tags[n], float)).any()]
    raw = {n: transform(n, np.asarray(tags[n], float)) for n in names}
    grid, mean = resample(t, raw, step)
    _, sd = resample(t, raw, step, grid[0], grid[-1] + step, how="std")
    run = running_windows(t, running, step, grid, settle=1)

    # --- alive: share of running windows where the value changed, and relative spread
    alive = {}
    for n in names:
        v = mean[n][run & np.isfinite(mean[n])]
        if len(v) < 10:
            alive[n] = 0.0
            continue
        changed = np.mean(np.abs(np.diff(v)) > 1e-9 * max(1.0, np.nanmax(np.abs(v))))
        spread = np.nanstd(v) / (np.nanmean(np.abs(v)) + 1e-9)
        alive[n] = float(changed * min(1.0, spread / 1e-3)) if spread > 1e-6 else 0.0

    # --- features per tag: level, change over 30 min, within-window scatter
    lag = max(1, int(round(1800 / step)))
    feats, owner = [], []
    for n in names:
        lvl = mean[n]
        chg = lvl - np.concatenate([np.full(lag, np.nan), lvl[:-lag]])
        for col in (lvl, chg, sd[n]):
            feats.append(col)
            owner.append(n)
    F = np.column_stack(feats)

    result = {"step": step, "horizon": horizon, "n_windows": int(run.sum()), "tags": []}
    ok = run & np.all(np.isfinite(F), axis=1)
    y = None
    if events:
        y = interval_mask(grid, step, [(e["start"], e.get("end") or e["start"] + step) for e in events], pad_before=horizon)
        result["positive_share"] = float(y[ok].mean()) if ok.any() else 0.0
    if y is None or ok.sum() < 200 or y[ok].sum() < 10 or (~y[ok]).sum() < 10:
        return _unsupervised(result, names, mean, run, alive, top)

    idx = np.nonzero(ok)[0]
    rng = np.random.default_rng(seed)
    if len(idx) > max_rows:   # keep it fast; order is preserved for the chronological split
        idx = np.sort(rng.choice(idx, max_rows, replace=False))
    Xa, ya = F[idx], y[idx].astype(int)

    # --- relation: mutual information per feature, best of a tag's 3 features, scaled to the best tag
    mi = mutual_info_classif(Xa, ya, random_state=seed)
    rel = {n: float(max(mi[j] for j in range(len(owner)) if owner[j] == n)) for n in names}

    # --- model: train on first 70 % in time, test on the rest; permutation importance per tag (all 3 features)
    cut = int(0.7 * len(idx))
    clf = HistGradientBoostingClassifier(max_depth=3, max_iter=150, learning_rate=0.08, random_state=seed)
    model_imp = {n: 0.0 for n in names}
    auc = None
    if 0 < ya[:cut].sum() < cut and 0 < ya[cut:].sum() < len(ya) - cut:
        clf.fit(Xa[:cut], ya[:cut])
        Xt, yt = Xa[cut:], ya[cut:]
        base = roc_auc_score(yt, clf.predict_proba(Xt)[:, 1])
        auc = float(base)
        for n in names:
            cols = [j for j in range(len(owner)) if owner[j] == n]
            drops = []
            for _ in range(3):
                Xp = Xt.copy()
                perm = rng.permutation(len(Xt))
                Xp[:, cols] = Xt[perm][:, cols]
                drops.append(base - roc_auc_score(yt, clf.predict_proba(Xp)[:, 1]))
            model_imp[n] = max(0.0, float(np.mean(drops)))
    result["model_auc"] = auc
    w_model = W_MODEL if auc is not None and auc >= 0.6 else 0.0   # a model no better than chance gets no say
    w_rel = W_REL + (W_MODEL - w_model)

    rmax = max(rel.values()) or 1.0
    mmax = max(model_imp.values()) or 1.0
    spans = [(e["start"], e.get("end") or e["start"] + step) for e in events]
    for n in names:
        parts = {"alive": round(alive[n], 3), "relation": round(rel[n] / rmax, 3),
                 "model": round(model_imp[n] / mmax, 3) if w_model else None}
        sc = W_ALIVE * alive[n] + w_rel * rel[n] / rmax + w_model * model_imp[n] / mmax
        result["tags"].append({"tag": n, "score": round(float(sc), 3), "parts": parts,
                               "reason": _reason(n, mean[n], grid, step, run, y, spans, horizon, alive[n])})
    result["tags"].sort(key=lambda r: -r["score"])
    result["tags"] = result["tags"][:top]
    return result


def _reason(n, v, grid, step, run, y, spans, horizon, alive) -> str:
    if alive == 0.0:
        return f"{n} does not change while the machine runs (flat or frozen): check the sensor or drop the tag"
    normal = v[run & ~y & np.isfinite(v)]
    if len(normal) < 10:
        return f"{n}: not enough normal data"
    med = np.median(normal)
    mad = 1.4826 * np.median(np.abs(normal - med)) + 1e-9
    hi, lo = np.percentile(normal, 90), np.percentile(normal, 10)
    zs, hits_hi, hits_lo, used = [], 0, 0, 0
    for s, e in spans:
        # the whole positive span of the event: lead window plus the event itself (long faults show late)
        w = (grid >= s - horizon) & (grid < max(e, s + step)) & run & np.isfinite(v)
        if w.sum() == 0:
            continue
        m = float(np.mean(v[w]))
        used += 1
        zs.append((m - med) / mad)
        hits_hi += m > hi
        hits_lo += m < lo
    if not used:
        return f"{n}: events happen only while stopped"
    z = float(np.median(zs))
    if max(hits_hi, hits_lo) / used < 0.3:
        return f"{n} looks normal around most events (moves with them in {max(hits_hi, hits_lo)} of {used})"
    word, hits = ("higher", hits_hi) if hits_hi >= hits_lo else ("lower", hits_lo)
    return f"{n} is {word} than normal around {hits} of {used} events (typical {z:+.1f} robust sd)"


def _unsupervised(result, names, mean, run, alive, top):
    """No events to learn from: rank by how alive a tag is and how much it drives the main variation."""
    use = [n for n in names if alive[n] > 0]
    share = {n: 0.0 for n in names}
    if len(use) >= 2:
        X = np.column_stack([mean[n] for n in use])
        X = X[run & np.all(np.isfinite(X), axis=1)]
        if len(X) > 10:
            Z = (X - X.mean(0)) / (X.std(0) + 1e-12)
            _, s, vt = np.linalg.svd(Z, full_matrices=False)
            lam = s ** 2 / s.dot(s)
            k = int(np.searchsorted(np.cumsum(lam), 0.8) + 1)
            w = (vt[:k] ** 2 * lam[:k, None]).sum(0)
            share = {n: float(w[i] / w.max()) for i, n in enumerate(use)} | {n: 0.0 for n in names if n not in use}
    result["model_auc"] = None
    result["note"] = "no events given: ranked by activity and share of the main variation only"
    for n in names:
        sc = 0.4 * alive[n] + 0.6 * share[n]
        reason = (f"{n} does not change while the machine runs (flat or frozen)" if alive[n] == 0 else
                  f"{n} carries {share[n] * 100:.0f}% of the strongest tag's share of the main variation")
        result["tags"].append({"tag": n, "score": round(sc, 3), "parts": {"alive": round(alive[n], 3), "variation": round(share[n], 3)},
                               "reason": reason})
    result["tags"].sort(key=lambda r: -r["score"])
    result["tags"] = result["tags"][:top]
    return result
