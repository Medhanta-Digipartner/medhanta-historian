"""Fast tests on small generated data (a few days, 30 s steps)."""
import numpy as np
import pytest
from fastapi.testclient import TestClient

from ml import golden, importance, mspc, pdm
from ml.app import app
from ml.features import k_of_n, resample
from sim.generate import generate
from sim.plant import DAY, Fault


@pytest.fixture(scope="module")
def small():
    t0 = 1_700_000_000.0 // DAY * DAY
    faults = [Fault("PUMP-07", "cavitation", t0 + 5 * DAY, 600, t0 + 5 * DAY + 3 * 3600, 0.8),
              Fault("PRESS-01", "feeder_starvation", t0 + 5.3 * DAY, 300, t0 + 5.3 * DAY + 2 * 3600, 0.9),
              Fault("AHU-03", "particle_burst", t0 + 5.5 * DAY, 0, t0 + 5.5 * DAY + 1800, 1.0)]
    ts, cols, labels = generate(6, 30.0, t0=t0, seed=5, faults=faults)
    return ts, cols, labels


def test_resample_and_persistence():
    t = np.arange(0, 600, 10.0)
    g, r = resample(t, {"x": t}, 60)
    assert len(g) == 10 and r["x"][0] == pytest.approx(25.0)
    f = np.array([1, 0, 1, 1, 0, 0, 0, 1], bool)
    assert k_of_n(f, 2, 3).tolist() == [False, False, True, True, True, False, False, False]


def test_mspc_limits_and_detects_cavitation(small):
    ts, cols, labels = small
    a = cols["PUMP-07"]
    names = ["VibRMS", "VibPeak", "BearingTemp", "MotorCurrent", "DischargePressure", "SuctionPressure", "Flow"]
    from ml.features import matrix, running_windows
    grid, r = resample(ts, {n: a[n] for n in names}, 300)
    run = running_windows(ts, a["Running"], 300, grid, settle=2)
    X = matrix(r, names)
    good = run & (grid < ts[0] + 4.5 * DAY)
    model = mspc.fit(X[good], names)
    assert 1 <= model["components"] < len(names)
    assert model["train_over_t2"] < 0.05 and model["train_over_spe"] < 0.05
    res = mspc.alarms(model, X, grid, 300, 3, 6, mask=run)
    hits = [e for e in res["episodes"] if ts[0] + 5 * DAY - 3600 <= e["start"] <= ts[0] + 5 * DAY + 3 * 3600]
    assert hits, "cavitation not found"
    assert hits[0]["top"][0]["tag"] in {"SuctionPressure", "DischargePressure", "VibRMS", "VibPeak"}


def test_iforest_json_matches_sklearn():
    from sklearn.ensemble import IsolationForest
    rng = np.random.default_rng(0)
    Z = rng.normal(size=(500, 4))
    m = mspc._iforest_fit(Z, 0, n_estimators=20)
    clf = IsolationForest(n_estimators=20, max_samples=256, random_state=0).fit(Z)
    assert np.allclose(mspc._iforest_score(m, Z), -clf.score_samples(Z), atol=1e-9)


def test_pdm_rul_on_synthetic_exponential():
    t = np.arange(0, 30 * DAY, 600.0)
    rng = np.random.default_rng(1)
    v = 1.6 + rng.normal(0, 0.03, len(t))
    on = t > 15 * DAY
    v[on] += 0.1 * (np.exp(0.25 * (t[on] - 15 * DAY) / DAY) - 1)    # reaches 4.5 at day 15 + ln(30)/0.25 = 28.6
    r = pdm.analyze(t, v, threshold=4.5, now=26 * DAY, n_boot=50)
    assert r["status"] in ("warn", "watch")
    assert r["rul_days"] is not None and abs((26 + r["rul_days"]) - 28.6) < 1.0
    flat = np.full(len(t), 2.0)
    assert pdm.analyze(t, flat, threshold=4.5)["status"] == "sensor_suspect"


def test_dtw_identity_and_shift():
    a = np.sin(np.linspace(0, 6, 80))[:, None]
    d0, p0 = golden.dtw(a, a)
    assert d0 == pytest.approx(0) and p0[0] == (0, 0) and p0[-1] == (79, 79)
    b = np.sin(np.linspace(0, 6, 90))[:, None]          # same shape, stretched in time
    assert golden.dtw(a, b, band=0.2)[0] < 0.01


def test_golden_flags_starved_batch(small):
    ts, cols, labels = small
    a = cols["PRESS-01"]
    tags = {k: a[k] for k in ["MainForce", "TabletWeight", "EjectionForce", "TurretSpeed"]}
    bs = [b for b in labels["batches"] if b["end"] and b["product"] == "PARA500"]
    fault_t = ts[0] + 5.3 * DAY
    bad = [b for b in bs if b["start"] <= fault_t + 1800 < b["end"]]
    good = [b for b in bs if b["end"] < ts[0] + 5 * DAY][:6]
    assert len(good) >= 3
    model = golden.fit({b["batch_id"]: golden.profile(ts, tags, b["start"], b["end"], a["Running"]) for b in good}, list(tags))
    if bad:
        sc = golden.score(model, golden.profile(ts, tags, bad[0]["start"], bad[0]["end"], a["Running"]))
        assert sc["deviates"] and sc["tags"][0]["tag"] in ("TabletWeight", "MainForce", "EjectionForce")


def test_importance_ranks_alive_tags(small):
    ts, cols, labels = small
    a = cols["PUMP-07"]
    tags = {k: a[k] for k in ["VibRMS", "BearingTemp", "Flow", "SuctionPressure", "Speed"]}
    tags["Frozen"] = np.full(len(ts), 3.0)
    ev = [{"start": f["start"], "end": f["end"]} for f in labels["faults"] if f["machine"] == "PUMP-07"]
    r = importance.rank(ts, tags, ev, a["Running"], top=6)
    frozen = [x for x in r["tags"] if x["tag"] == "Frozen"][0]
    assert frozen["parts"]["alive"] == 0 and "flat" in frozen["reason"]
    assert r["tags"][0]["tag"] in ("SuctionPressure", "VibRMS")


def test_api_round_trip(small):
    ts, cols, labels = small
    a = cols["PUMP-07"]
    c = TestClient(app)
    assert c.get("/health").json()["ok"]
    names = ["VibRMS", "BearingTemp", "SuctionPressure", "DischargePressure", "Flow"]
    body = {"t": ts.tolist(), "tags": {n: a[n].tolist() for n in names}, "running": a["Running"].tolist()}
    m = c.post("/mspc/fit", json={**body, "good": [ts[0], ts[0] + 4.5 * DAY]})
    assert m.status_code == 200, m.text
    model = m.json()
    assert model["kind"] == "mspc_set" and "iforest" in model["models"]["all"]
    s = c.post("/mspc/score", json={**body, "model": model, "contributions_at": ts[0] + 5 * DAY + 3600})
    assert s.status_code == 200 and len(s.json()["contributions"]["spe"]) == len(names)
    p = c.post("/pdm", json={**body, "signal": "VibRMS", "threshold": 4.5})
    assert p.status_code == 200 and p.json()["status"] in ("normal", "watch", "insufficient_data")
    bad = c.post("/mspc/score", json={**body, "model": {"kind": "pickle"}})
    assert bad.status_code == 422


# ---------------------------------------------------------------- the demo timeline (what the live demo showed)
def _demo_press(now: float, days: int = 20):
    """Press history as the demo seeds it (same fault schedule, 60 s steps), as 10-minute means like the app sends."""
    from sim.plant import demo_schedule
    t0 = now - days * DAY
    ts, cols, _ = generate(days, 60.0, t0, 31, 17, demo_schedule(t0, now))
    p = cols["PRESS-01"]
    k = ((ts - ts[0]) // 600).astype(int)
    n = int(k.max()) + 1
    mean = lambda a: np.bincount(k, weights=np.asarray(a, float), minlength=n) / np.maximum(np.bincount(k, minlength=n), 1)
    t = ts[0] + np.arange(n) * 600.0
    return {"t": t.tolist(), "running": (mean(p["Running"]) >= 0.5).astype(float).tolist(),
            "tags": {"EjectionForce": mean(p["EjectionForce"]).tolist(), "MainForce": mean(p["MainForce"]).tolist()},
            "signal": "EjectionForce", "covariates": ["MainForce"], "threshold_rel": 0.6, "direction": "up",
            "stat": "median", "warn_days": 7, "alarm_days": 2}


def test_pdm_press_after_part_change_on_the_demo_timeline():
    """Live demo 29 Nov 18:45 UTC: punches changed 25 Nov 16:48, new wear from 27 Nov 04:48 (crosses +60 % about
    7 Dec 22:00, 8.1 days on). Before the fix: 'insufficient data' (a product change read as a part change, too
    few running hours in the baseline) and no recommendation."""
    import datetime as dt
    now = dt.datetime(2026, 11, 29, 18, 45, tzinfo=dt.timezone.utc).timestamp()
    part_change = dt.datetime(2026, 11, 25, 16, 48, tzinfo=dt.timezone.utc).timestamp()
    r = TestClient(app).post("/pdm", json=_demo_press(now)).json()
    assert r["status"] in ("watch", "warn"), r["status"]
    assert abs(r["reset_at"] - part_change) <= 2 * 3600            # the part change, not a product change
    assert r["correction"]["kind"] == "multiplicative" and abs(r["correction"]["coef"][1] - 0.5) < 0.1
    assert r["onset"] is not None
    # the screen shows the load-corrected series and value (what the trend and threshold refer to)
    assert r["series_corrected"] and r["current"] > r["baseline"]["median"] and 0 < r["progress"] < 1
    true_left = 8.1
    assert r["rul_days"] is not None and true_left / 2.5 < r["rul_days"] < true_left * 2.5
    lo, hi = r["rul_range_days"]
    assert lo <= true_left <= (hi if hi is not None else np.inf)      # the range holds the real remaining life


def test_pdm_press_rul_tracks_the_wear_a_few_days_on():
    import datetime as dt
    now = dt.datetime(2026, 12, 3, 12, tzinfo=dt.timezone.utc).timestamp()     # 4.4 days before the crossing
    r = TestClient(app).post("/pdm", json=_demo_press(now, 16)).json()
    assert r["status"] in ("warn", "alarm") and r["rul_days"] is not None
    assert abs(r["rul_days"] - 4.4) < 2.0
    lo, hi = r["rul_range_days"]
    assert lo <= r["rul_days"] <= (hi if hi is not None else np.inf)


def test_pdm_ahu_filter_gets_a_time_on_the_demo_timeline():
    """Live demo 29 Nov 18:45 UTC: FilterDP about 9 % of the way to 350 Pa. Before: 'too early for a time estimate'
    and no time at all. Now still no remaining-life estimate (too early), but the time at the current rate."""
    import datetime as dt
    from sim.plant import demo_schedule
    now = dt.datetime(2026, 11, 29, 18, 45, tzinfo=dt.timezone.utc).timestamp()
    days = 20
    t0 = now - days * DAY
    ts, cols, _ = generate(days + 16, 60.0, t0, 31, 17, demo_schedule(t0, now + 16 * DAY))   # and the future, for the truth
    a = cols["AHU-03"]
    k = ((ts - ts[0]) // 600).astype(int)
    n = int(k.max()) + 1
    mean = lambda x: np.bincount(k, weights=np.asarray(x, float), minlength=n) / np.maximum(np.bincount(k, minlength=n), 1)
    t, dp, run = ts[0] + np.arange(n) * 600.0, mean(a["FilterDP"]), (mean(a["FanRunning"]) >= 0.5).astype(float)
    past = t <= now
    r = TestClient(app).post("/pdm", json={"t": t[past].tolist(), "tags": {"FilterDP": dp[past].tolist()}, "running": run[past].tolist(),
                                           "signal": "FilterDP", "threshold": 350, "direction": "up", "stat": "median"}).json()
    hourly = np.array([np.median(dp[i:i + 72]) for i in range(len(dp))])            # 12 h median after each point
    cross = t[np.nonzero((t > now) & (hourly >= 350))[0][0]] + 6 * 3600
    true_left = (cross - now) / DAY
    assert r["status"] == "watch" and r["rul_days"] is None
    assert abs(r["rate_days"] - true_left) < 0.3 * true_left, (r["rate_days"], true_left)
    assert "current rate" in r["note"]
