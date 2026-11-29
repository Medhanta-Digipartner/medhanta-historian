"""Golden batch: the profile of the best batches, with bands, and a score for any batch (also a running one).

  1. Profile per batch: 1-minute means of each tag over the batch, running minutes only (so a minor stop does not
     shift the profile), on the batch's own running-time axis.
  2. Best batches: lowest reject rate (or the ones the engineer picks); at least 3.
  3. Reference = the medoid of the best batches (smallest total DTW distance to the others).
  4. Every best batch is aligned to the reference with DTW (dynamic time warping, Sakoe-Chiba band), on z-scored
     tags so all tags count equally. Bands per reference minute: median +/- k x robust sd (1.4826 x MAD), with a
     floor so a very tight golden set does not make every batch fail.
  5. Score: align the batch to the reference (open end for a running batch), then per tag the share of minutes
     outside the band, the first time it left, and the worst deviation in band widths. A batch "deviates" when a
     tag is out of band for >= 10 % of it (k = 3.5 and 10 % were chosen on simulated data: 3.0 / 5 % flagged
     about 15 % of clean batches).
"""
from __future__ import annotations

import numpy as np

from .features import resample


def profile(t, tags: dict, start: float, end: float, running=None, step: float = 60.0) -> dict[str, np.ndarray]:
    t = np.asarray(t, float)
    m = (t >= start) & (t < end)
    sub = {k: np.asarray(v, float)[m] for k, v in tags.items()}
    grid, r = resample(t[m], sub, step, start, end)
    keep = np.ones(len(grid), bool)
    if running is not None:
        _, rr = resample(t[m], {"r": (np.asarray(running, float)[m] > 0.5).astype(float)}, step, start, end)
        keep = np.nan_to_num(rr["r"]) >= 0.999
    for k in r:
        keep &= np.isfinite(r[k])
    return {k: v[keep] for k, v in r.items()}


def dtw(a: np.ndarray, b: np.ndarray, band: float = 0.1, open_end: bool = False):
    """DTW between multivariate series a (n x d) and b (m x d). Returns (distance, path as list of (i, j)).

    With open_end the path may stop anywhere in b (a running batch is compared with the start of the reference).
    The band limits |i/n - j/m| so the alignment cannot do absurd stretches.
    """
    n, m = len(a), len(b)
    w = max(int(band * max(n, m)), abs(n - m) if not open_end else 0, 2)
    D = np.full((n + 1, m + 1), np.inf)
    D[0, 0] = 0.0
    for i in range(1, n + 1):
        jc = int(round(i * m / n)) if not open_end else i
        lo, hi = max(1, jc - w), min(m, jc + w)
        if lo > hi:
            continue
        cost = np.sum((b[lo - 1:hi] - a[i - 1]) ** 2, axis=1)
        prev = np.minimum(D[i - 1, lo - 1:hi], D[i - 1, lo:hi + 1])
        row = np.empty(hi - lo + 1)
        # left-to-right dependency inside the row (insertion), done in a small loop
        best_left = np.inf
        for k in range(hi - lo + 1):
            v = cost[k] + min(prev[k], best_left)
            row[k] = v
            best_left = v
        D[i, lo:hi + 1] = row
    j_end = int(np.argmin(D[n, 1:]) + 1) if open_end else m
    if not np.isfinite(D[n, j_end]):
        raise ValueError("no alignment inside the band (batches too different in length)")
    i, j = n, j_end
    path = [(i - 1, j - 1)]
    while i > 1 or j > 1:
        opts = []
        if i > 1 and j > 1:
            opts.append((D[i - 1, j - 1], i - 1, j - 1))
        if i > 1:
            opts.append((D[i - 1, j], i - 1, j))
        if j > 1:
            opts.append((D[i, j - 1], i, j - 1))
        _, i, j = min(opts)
        path.append((i - 1, j - 1))
    path.reverse()
    return float(D[n, j_end]) / (n + j_end), path


def _stack(p: dict, names):
    return np.column_stack([p[k] for k in names])


def warp_to_ref(x: np.ndarray, path, m: int) -> np.ndarray:
    """Values of x on the reference axis (mean of the points mapped to each reference minute)."""
    acc = np.zeros((m, x.shape[1]))
    cnt = np.zeros(m)
    for i, j in path:
        acc[j] += x[i]
        cnt[j] += 1
    out = np.full((m, x.shape[1]), np.nan)
    ok = cnt > 0
    out[ok] = acc[ok] / cnt[ok, None]
    return out


def fit(profiles: dict[str, dict], names: list[str], k: float = 3.5, band: float = 0.1, floor_rel: float = 0.01,
        downsample: int = 2) -> dict:
    """profiles = {batch_id: {tag: array}} of the chosen best batches. Returns a JSON-able golden model."""
    ids = [b for b in profiles if len(next(iter(profiles[b].values()))) >= 20]
    if len(ids) < 3:
        raise ValueError("need at least 3 good batches with data")
    X = {b: _stack(profiles[b], names)[::downsample] for b in ids}
    allv = np.vstack(list(X.values()))
    mu, sd = allv.mean(0), allv.std(0) + 1e-9
    Z = {b: (X[b] - mu) / sd for b in ids}
    # medoid: total DTW distance to the others
    dist = np.zeros((len(ids), len(ids)))
    for a in range(len(ids)):
        for c in range(a + 1, len(ids)):
            dist[a, c] = dist[c, a] = dtw(Z[ids[a]], Z[ids[c]], band)[0]
    ref = ids[int(np.argmin(dist.sum(1)))]
    m = len(Z[ref])
    warped = []
    for b in ids:
        _, path = dtw(Z[b], Z[ref], band)
        warped.append(warp_to_ref(X[b], path, m))
    W = np.stack(warped)                              # batches x minutes x tags
    med = np.nanmedian(W, axis=0)
    rsd = 1.4826 * np.nanmedian(np.abs(W - med), axis=0)
    floor = floor_rel * np.maximum(np.abs(np.nanmedian(med, axis=0)), 1e-6)   # 1 % of typical level
    rsd = np.maximum(rsd, floor)
    return {"kind": "golden_batch", "names": names, "batches": ids, "reference": ref, "k": k, "band": band,
            "downsample": downsample, "step_s": 60 * downsample, "mean": mu.tolist(), "std": sd.tolist(),
            "median": med.tolist(), "sigma": rsd.tolist(), "ref_z": Z[ref].tolist()}


def score(model: dict, prof: dict, partial: bool = False, min_out_frac: float = 0.10) -> dict:
    names = model["names"]
    x = _stack(prof, names)[::model["downsample"]]
    if len(x) < 10:
        raise ValueError("batch too short to score")
    mu, sd = np.asarray(model["mean"]), np.asarray(model["std"])
    ref_z = np.asarray(model["ref_z"])
    dist, path = dtw((x - mu) / sd, ref_z, model["band"], open_end=partial)
    m_used = path[-1][1] + 1
    xw = warp_to_ref(x, path, len(ref_z))[:m_used]
    med = np.asarray(model["median"])[:m_used]
    sig = np.asarray(model["sigma"])[:m_used]
    dev = (xw - med) / sig                             # deviation in robust sd
    out_band = np.abs(dev) > model["k"]
    tags = []
    for j, n in enumerate(names):
        o = out_band[:, j]
        first = int(np.argmax(o)) if o.any() else None
        tags.append({"tag": n, "out_frac": round(float(np.nanmean(o)), 4),
                     "first_out_min": None if first is None else first * model["step_s"] / 60,
                     "worst_sd": round(float(np.nanmax(np.abs(dev[:, j]))), 2),
                     "direction": None if first is None else ("high" if np.nanmedian(dev[o, j]) > 0 else "low")})
    tags.sort(key=lambda r: -r["out_frac"])
    flagged = [r for r in tags if r["out_frac"] >= min_out_frac]
    reason = ("inside the golden bands" if not flagged else
              "; ".join(f"{r['tag']} {r['direction']} for {r['out_frac'] * 100:.0f}% of the batch"
                        f" (from minute {r['first_out_min']:.0f})" for r in flagged[:2]))
    return {"distance": round(dist, 4), "progress": round(m_used / len(ref_z), 3), "deviates": bool(flagged),
            "tags": tags, "reason": reason,
            "bands": {"t_min": (np.arange(m_used) * model["step_s"] / 60).tolist(),
                      "batch": np.round(xw, 4).tolist(), "median": np.round(med, 4).tolist(),
                      "lo": np.round(med - model["k"] * sig, 4).tolist(), "hi": np.round(med + model["k"] * sig, 4).tolist()}}
