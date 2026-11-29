"""Fast synthetic history: months of data for the 3 machines with labelled faults.

  python -m sim.generate --days 120 --dt 30 --out data/hist120

Writes <out>/<MACHINE>.npz (t + one float32 array per numeric tag) and <out>/labels.json (faults, batches,
stops). Same physics as the live simulators (sim/plant.py).
"""
from __future__ import annotations

import argparse
import json
import os
import time

import numpy as np

from .plant import DAY, build_plant, default_faults


def generate(days: int, dt: float, t0: float | None = None, seed: int = 11, fault_seed: int = 7, faults=None):
    t0 = float(t0 if t0 is not None else (int(time.time() // DAY) - days) * DAY)
    faults = default_faults(t0, days, fault_seed) if faults is None else faults
    machines = build_plant(faults, t0, seed)
    n = int(days * DAY / dt)
    ts = t0 + np.arange(n) * dt
    cols: dict[str, dict[str, np.ndarray]] = {}
    for m in machines:
        first = m.step(t0, dt)
        num = [k for k, v in first.items() if not isinstance(v, str)]
        arr = {k: np.empty(n, dtype=np.float64 if k.endswith("Count") else np.float32) for k in num}
        for i in range(n):
            row = m.step(float(ts[i]), dt)
            for k in num:
                arr[k][i] = float(row[k])
        cols[m.name] = arr
    press = machines[0]
    labels = {"t0": t0, "days": days, "dt": dt, "faults": [f.as_label() for f in faults],
              "batches": press.batches, "stops": press.stops}
    return ts, cols, labels


def save(out: str, ts, cols, labels):
    os.makedirs(out, exist_ok=True)
    for name, arr in cols.items():
        np.savez_compressed(os.path.join(out, f"{name}.npz"), t=ts, **arr)
    with open(os.path.join(out, "labels.json"), "w") as fh:
        json.dump(labels, fh, indent=1)


def load(out: str):
    with open(os.path.join(out, "labels.json")) as fh:
        labels = json.load(fh)
    data = {}
    for fn in os.listdir(out):
        if fn.endswith(".npz"):
            z = np.load(os.path.join(out, fn))
            data[fn[:-4]] = {k: z[k] for k in z.files}
    return data, labels


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=120)
    ap.add_argument("--dt", type=float, default=30.0)
    ap.add_argument("--out", default="data/hist")
    ap.add_argument("--seed", type=int, default=11)
    a = ap.parse_args()
    t = time.time()
    ts, cols, labels = generate(a.days, a.dt, seed=a.seed)
    save(a.out, ts, cols, labels)
    print(f"{len(ts)} steps x {len(cols)} machines, {len(labels['faults'])} faults, "
          f"{len(labels['batches'])} batches in {time.time() - t:.1f}s -> {a.out}")
