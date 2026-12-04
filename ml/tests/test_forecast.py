"""HI-3 (4 Dec 2026 screen check): the wear chart and the text next to it come from the same estimate."""
import numpy as np

from ml import pdm
from ml.app import forecast_curve

NOW = 1_800_000_000.0
DAY = 86400.0


def _crossing_day(curve, thr):
    t, v = np.asarray(curve["t"], float), np.asarray(curve["value"], float)
    i = int(np.argmax(v >= thr - 1e-9))
    assert v[i] >= thr - 1e-9, "the line never reaches the threshold"
    return (t[i] - NOW) / DAY


def test_too_early_rate_line_reaches_the_threshold_when_the_text_says():
    # a steep curve fit (it would cross in ~7 days) but the text says "at the current rate about 59.2 days"
    fit = {"kind": "exp", "a": 1.0, "c": 0.3, "r": 0.4, "sgn": 1.0}
    grid = NOW + np.arange(-5, 0.01, 1 / 24) * DAY
    r = {"fit": fit, "now": NOW, "onset": NOW - 3 * DAY, "threshold": 4.5, "current": 1.62, "rul_days": None, "rate_days": 59.2}
    c = forecast_curve(r, grid, np.full(len(grid), 1.6))
    assert abs(_crossing_day(c, 4.5) - 59.2) < 0.3
    assert abs(float(np.interp(NOW, c["t"], c["value"])) - 1.62) < 1e-9     # starts at the value the text gives


def test_remaining_life_curve_crosses_at_the_remaining_life():
    fit = {"kind": "linear", "a": 2.0, "b": 0.25, "sgn": 1.0}               # 2.0 now, +0.25 a day -> 4.5 in 10 days
    grid = NOW + np.arange(-5, 0.01, 1 / 24) * DAY
    rul = pdm.crossing(fit, 4.5)
    r = {"fit": fit, "now": NOW, "onset": NOW - 4 * DAY, "threshold": 4.5, "current": 2.0, "rul_days": rul, "rate_days": None}
    c = forecast_curve(r, grid, np.full(len(grid), 2.0))
    assert abs(_crossing_day(c, 4.5) - rul) < 0.3


def test_no_time_claimed_no_forecast():
    fit = {"kind": "linear", "a": 2.0, "b": 0.25, "sgn": 1.0}
    grid = NOW + np.arange(-5, 0.01, 1 / 24) * DAY
    r = {"fit": fit, "now": NOW, "onset": NOW - 4 * DAY, "threshold": 4.5, "current": 2.0, "rul_days": None, "rate_days": None}
    c = forecast_curve(r, grid, np.full(len(grid), 2.0))
    assert max(c["t"]) <= NOW + 1e-6
