"""Soft sensor (C6): the PLS model, its honest validation, the applicability check, the worker endpoints and the DEMO
simulated lab (same numbers as server/demolab.ts: shared vectors with test/phase4.test.ts)."""
import numpy as np
import pytest
from fastapi.testclient import TestClient

from ml import soft
from ml.app import app
from sim.lab import fnv1a, gauss, lab_results


def test_demo_lab_vectors_match_the_app():
    assert fnv1a("B261201-0800|granule") == 1280732014
    assert gauss("B261201-0800", "granule") == pytest.approx(-1.7578549020513599, abs=1e-12)
    assert lab_results("B261201-0800", 0, 15.3) == {"hardness": 89.5, "dissolution": 94.0}
    assert lab_results("X1", 1, 23.0) == {"hardness": 127.9, "dissolution": 97.0}


def _data(n=80, noise=1.0, seed=3):
    rng = np.random.default_rng(seed)
    density = rng.normal(0, 1, n)
    X = np.column_stack([15 + 0.6 * density + rng.normal(0, 0.05, n),      # force follows density
                         560 + 7 * density + rng.normal(0, 0.5, n),        # weight too (collinear)
                         55 + rng.normal(0, 0.01, n)])                     # speed barely moves
    y = 95 + 6 * density + rng.normal(0, noise, n)
    return X, y


def test_fit_validates_on_held_out_batches_and_passes_a_real_relation():
    X, y = _data()
    m = soft.fit(X, y, ["MainForce", "TabletWeight", "TurretSpeed"], spec={"lo": 85, "hi": 105})
    v = m["validation"]
    assert v["n_test"] == 20 and v["n_train"] == 60
    assert v["passed"] and v["r2"] > 0.9 and v["rmse"] < 1.5 and v["skill"] > 0.6
    assert 0.75 <= v["coverage"] <= 1.0
    assert len(v["test"]) == 20
    # the exported linear form predicts like the model, and the interval is the CV error quantile
    names = ["MainForce", "TabletWeight", "TurretSpeed"]
    assert m["names"] == ["MainForce", "TabletWeight"] and m["left_out"] == ["TurretSpeed"]   # a set point: left out
    s = soft.score(m, dict(zip(names, X[0])))
    assert s["lo"] == pytest.approx(s["pred"] - m["halfwidth"]) and s["inside"]
    assert s["contributions"][0]["tag"] in ("MainForce", "TabletWeight")


def test_fit_on_noise_does_not_pass():
    rng = np.random.default_rng(1)
    X = rng.normal(0, 1, (60, 3))
    y = rng.normal(100, 3, 60)
    m = soft.fit(X, y, ["a", "b", "c"])
    assert not m["validation"]["passed"]
    assert m["validation"]["r2"] < 0.5


def test_refuses_too_few_batches_and_flags_out_of_range_batches():
    X, y = _data(n=12)
    with pytest.raises(ValueError, match="at least 15"):
        soft.fit(X, y, ["f", "w", "s"])
    X, y = _data()
    m = soft.fit(X, y, ["f", "w", "s"], spec={"lo": 85, "hi": 105})
    at = lambda d: dict(zip(["f", "w", "s"], X.mean(0) + np.array(d)))
    assert not soft.score(m, at([0, 60, 0]))["inside"]   # weight far off while force is normal: off the PLS plane
    hi = soft.score(m, at([3.0, 35.0, 0]))
    assert hi["status"] == "out" and hi["pred"] > 105


def test_worker_fit_and_score_running_batch():
    c = TestClient(app)
    X, y = _data(n=30)
    t, f, w, run, batches = [], [], [], [], []
    for i in range(30):                              # 30 batches of 60 minutes, 20 min apart, a 1-minute value each
        s = 1_700_000_000 + i * 80 * 60
        for k in range(60):
            t.append(s + k * 60); f.append(X[i, 0]); w.append(X[i, 1]); run.append(1)
        batches.append({"id": f"B{i}", "start": s, "end": s + 3600, "y": float(y[i])})
    r = c.post("/soft/fit", json={"t": t, "tags": {"MainForce": f, "TabletWeight": w}, "running": run, "names": ["MainForce", "TabletWeight"],
                                  "batches": batches, "spec": {"lo": 85, "hi": 105}})
    assert r.status_code == 200, r.text
    model = r.json()
    assert model["kind"] == "soft_sensor" and model["n"] == 30 and model["validation"]["n_test"] == 8
    # a running batch with 30 minutes so far; one with 10 minutes is too short to predict
    s = 1_800_000_000
    tt = [s + k * 60 for k in range(30)]
    sc = c.post("/soft/score", json={"model": model, "t": tt, "tags": {"MainForce": [X[0, 0]] * 30, "TabletWeight": [X[0, 1]] * 30}, "running": [1] * 30, "start": s})
    assert sc.status_code == 200 and sc.json()["minutes"] == 30 - soft.SETTLE
    assert sc.json()["pred"] == pytest.approx(soft.score(model, {"MainForce": X[0, 0], "TabletWeight": X[0, 1]})["pred"])
    short = c.post("/soft/score", json={"model": model, "t": tt[:10], "tags": {"MainForce": [15.0] * 10, "TabletWeight": [560.0] * 10}, "running": [1] * 10, "start": s})
    assert short.json()["pred"] is None
    assert c.post("/soft/score", json={"model": {"kind": "x"}, "t": tt, "tags": {}, "start": s}).status_code == 422


def test_steady_tags_hold_their_last_value_between_stored_values():
    # a deadband historian stores a steady tag only when it changes: here the speed once before the batch, the force
    # every minute; the batch still has 60 running minutes and the speed's held value
    t = [900.0] + [960.0 + k * 60 for k in range(60)]
    speed = [55.0] + [None] * 60
    force = [None] + [15.0] * 60
    run = [1] + [None] * 60
    f, n = soft.batch_features(np.asarray(t), {"TurretSpeed": np.array(speed, dtype=float), "MainForce": np.array(force, dtype=float)},
                               np.array(run, dtype=float), 960.0, 960.0 + 3600, ["TurretSpeed", "MainForce"])
    assert n == 60 - soft.SETTLE and f.tolist() == [55.0, 15.0]
