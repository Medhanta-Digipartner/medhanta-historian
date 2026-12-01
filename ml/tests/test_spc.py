"""CUSUM parity tests. The worker definition must match shared/spc.ts exactly on these vectors (A3)."""
import numpy as np
from fastapi.testclient import TestClient

from ml import spc
from ml.app import app

client = TestClient(app)


def test_cusum_high_side_matches_shared_vector():
    # same vector and parameters as test/spc.test.ts "high-side drift"
    r = spc.cusum([0, 0, 0, 1, 2, 3, 4, 5], target=0, k=0.5, h=3)
    assert np.allclose(r["c_plus"], [0, 0, 0, 0.5, 2.0, 4.5, 8.0, 12.5])
    assert np.all(r["c_minus"] == 0)
    assert r["first_ooc"] == 5
    assert list(r["signal"][5:]) == [1, 1, 1]


def test_cusum_low_side_matches_shared_vector():
    r = spc.cusum([0, 0, -1, -2, -3], target=0, k=0.5, h=2)
    assert np.allclose(r["c_minus"], [0, 0, 0.5, 2.0, 4.5])
    assert r["first_ooc"] == 4
    assert r["signal"][4] == -1


def test_cusum_holds_over_gaps():
    r = spc.cusum([0, 1, float("nan"), 2, 3], target=0, k=0.5, h=100)
    # the nan point holds the running sums (no growth, no reset)
    assert r["c_plus"][1] == r["c_plus"][2]


def test_cusum_endpoint_defaults_and_times():
    t = [float(i) for i in range(8)]
    v = [0, 0, 0, 1, 2, 3, 4, 5]
    res = client.post("/spc/cusum", json={"t": t, "v": v, "target": 0, "k": 0.5, "h": 3})
    assert res.status_code == 200
    body = res.json()
    assert body["first_ooc"] == 5
    assert body["first_ooc_t"] == 5.0
    assert body["c_plus"][-1] == 12.5


def test_cusum_endpoint_needs_values():
    assert client.post("/spc/cusum", json={}).status_code == 422
