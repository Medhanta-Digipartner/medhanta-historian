"""Honest validation of the ML on simulated plant data with labelled faults.

  python -m ml.validate --tune data/hist120 --test data/hist_test --out ml/VALIDATION.md

Settings below were chosen by looking at the tuning set only; the report gives the held-out (test) numbers
and, for comparison, the tuning numbers. Faults are only used to score, except that the "good period" used to fit
MSPC / baselines skips labelled faults (an engineer would also pick a clean period).
"""
from __future__ import annotations

import argparse
import json
import time

import numpy as np

from sim.generate import load

from . import golden, importance, mspc, pdm
from .features import MACHINE_TAGS, RUNNING_TAG, causal_baseline, episodes, interval_mask, k_of_n, matrix, resample, running_windows

DAY, H = 86400.0, 3600.0
WEEK = 7 * DAY

# ---- fixed settings (tuned on the tuning set only) -------------------------------------------------------
MSPC_STEP = 300.0          # 5-minute windows
MSPC_TRAIN_DAYS = 14
# MSPC on deviations from the previous 7 days' median for the utilities, whose normal state drifts slowly
# (filter loading, impeller wear); off for the press, where it doubled false alarms on the tuning set.
MSPC_DETREND_DAYS = {"PRESS-01": 0, "AHU-03": 7, "PUMP-07": 7}
MSPC_K, MSPC_N = 3, 6      # alarm when 3 of the last 6 windows (15 of 30 min) are over a limit
MATCH_GRACE = 2 * H        # an alarm up to 2 h after a fault ends still belongs to it
# Faults MSPC is not meant to catch: jams are stops (the machine state shows them directly, and MSPC looks at
# running windows only); impeller wear is a slow drift over the whole run (that is PdM's job, see note).
MSPC_SKIP = {"jam", "impeller_wear"}

PDM_SIGNALS = [  # machine, tag, options; thresholds are physical / engineering choices, not fitted
    ("PUMP-07", "VibRMS", {"threshold": 4.5}),                       # ISO 10816-3 group 2 rigid: zone C/D boundary
    ("PUMP-07", "BearingTemp", {"threshold": 70.0}),                 # typical bearing alarm, ~25 K over normal
    ("PRESS-01", "EjectionForce", {"threshold_rel": 0.6, "covariates": ["MainForce"]}),  # +60 % at same force
    ("PRESS-01", "MainForce", {"threshold_rel": 1.5, "stat": "cv"}),  # force scatter 2.5x normal
    ("AHU-03", "FilterDP", {"threshold": 350.0}),                    # ~2.5x clean filter dP
]
PDM_EVERY = 6 * H
PDM_KINDS = {"PUMP-07": {"bearing_wear"}, "PRESS-01": {"punch_wear"}, "AHU-03": {"filter_clog"}}

EXPECTED_TAGS = {  # tags that physically carry the simulated faults (for the importance check)
    "PRESS-01": {"EjectionForce", "TabletWeight", "MainForce", "PreForce", "MotorCurrent"},
    "AHU-03": {"FilterDP", "FanSpeed", "Airflow", "RoomDP", "RoomRH", "Particles05", "Particles5"},
    "PUMP-07": {"VibRMS", "VibPeak", "BearingTemp", "SuctionPressure", "DischargePressure"},
}


def faults_of(labels, machine, skip=()):
    return [f for f in labels["faults"] if f["machine"] == machine and f["kind"] not in skip]


def fspan(f, t_end):
    return f["start"], (f["end"] if f["end"] is not None else t_end)


def product_per_window(grid, step, batches):
    prod = np.array([""] * len(grid), dtype=object)
    for b in batches:
        e = b["end"] or grid[-1] + step
        prod[(grid + step > b["start"]) & (grid < e)] = b["product"]
    return prod


# ============================================================================================ MSPC
def eval_mspc(data, labels):
    res = {}
    for m, names in MACHINE_TAGS.items():
        a = data[m]
        t = a["t"]
        grid, r = resample(t, {n: a[n] for n in names}, MSPC_STEP)
        run = running_windows(t, a[RUNNING_TAG[m]], MSPC_STEP, grid, settle=2)
        X = matrix(r, names)
        all_f = faults_of(labels, m)
        bad = interval_mask(grid, MSPC_STEP, [fspan(f, t[-1]) for f in all_f if f["kind"] != "impeller_wear"])
        train_end = grid[0] + MSPC_TRAIN_DAYS * DAY
        groups = product_per_window(grid, MSPC_STEP, labels["batches"]) if m == "PRESS-01" else np.array(["all"] * len(grid), dtype=object)
        if MSPC_DETREND_DAYS.get(m):
            base = causal_baseline(grid, X, run, MSPC_DETREND_DAYS[m], groups)
            X = X - base   # deviation from the last week's normal level (see features.causal_baseline)
        flags = {"mspc": np.zeros(len(grid), bool), "iforest": np.zeros(len(grid), bool)}
        alarm = {k: np.zeros(len(grid), bool) for k in ("mspc", "iforest", "both")}
        eps_mspc = []
        test = (grid >= train_end) & run
        for g in sorted(set(groups[run])):
            if not g:
                continue
            gm = groups == g
            tr = gm & run & (grid < train_end) & ~bad
            model = mspc.fit(X[tr], names)
            out = mspc.alarms(model, X, grid, MSPC_STEP, MSPC_K, MSPC_N, mask=gm & test)
            s = out["scores"]
            valid = s["ok"] & gm & test
            f_m = valid & ((s["t2"] > model["t2_limit"]) | (s["spe"] > model["spe_limit"]))
            f_i = valid & (s["if_score"] > model["iforest"]["threshold"])
            flags["mspc"] |= f_m
            flags["iforest"] |= f_i
            eps_mspc += out["episodes"]
        for k in alarm:
            f = flags["mspc"] if k == "mspc" else flags["iforest"] if k == "iforest" else (flags["mspc"] & flags["iforest"])
            alarm[k] = k_of_n(f, MSPC_K, MSPC_N) & test
        weeks = test.sum() * MSPC_STEP / WEEK
        targets = [f for f in all_f if f["kind"] not in MSPC_SKIP and f["start"] >= train_end]
        res[m] = {k: score_alarms(alarm[k], grid, MSPC_STEP, targets, all_f, t[-1], weeks) for k in alarm}
        # which tag the contribution plot named first, for the matched episodes (explainability check)
        res[m]["mspc"]["top_tag_by_kind"] = top_tags(eps_mspc, targets, t[-1])
    return res


def score_alarms(alarm, grid, step, targets, all_faults, t_end, weeks):
    eps = episodes(alarm, grid, step)
    drift = [f for f in all_faults if f["kind"] == "impeller_wear"]
    tp = fp = fp_drift = 0
    fp_hours = 0.0
    for s, e, _, _ in eps:
        if any(f["start"] - MATCH_GRACE <= s < fspan(f, t_end)[1] + MATCH_GRACE for f in all_faults if f["kind"] != "impeller_wear"):
            tp += 1
        else:
            fp += 1
            fp_hours += (e - s) / H
            fp_drift += bool(drift)
    by_kind = {}
    for f in targets:
        fs, fe = fspan(f, t_end)
        # found = an alarm episode that starts inside the fault (or up to 2 h after it); an alarm that was already
        # on before the fault began does not count as finding it
        hit = [s for s, e, _, _ in eps if fs - MATCH_GRACE <= s < fe + MATCH_GRACE]
        d = by_kind.setdefault(f["kind"], {"n": 0, "found": 0, "delays_min": []})
        d["n"] += 1
        if hit:
            d["found"] += 1
            d["delays_min"].append(max(0.0, (min(hit) - fs) / 60))
    for d in by_kind.values():
        d["recall"] = d["found"] / d["n"]
        d["median_delay_min"] = float(np.median(d["delays_min"])) if d["delays_min"] else None
        del d["delays_min"]
    n_t = sum(d["n"] for d in by_kind.values())
    return {"episodes": len(eps), "tp": tp, "fp": fp, "precision": tp / len(eps) if eps else None,
            "recall": sum(d["found"] for d in by_kind.values()) / n_t if n_t else None,
            "false_per_week": fp / weeks if weeks else None, "by_kind": by_kind,
            "false_alarm_time_share": fp_hours * H / (weeks * WEEK) if weeks else None,
            "fp_while_drift": fp_drift if drift else None}


def top_tags(eps, targets, t_end):
    out = {}
    for f in targets:
        fs, fe = fspan(f, t_end)
        for e in eps:
            if fs - MATCH_GRACE <= e["start"] < fe + MATCH_GRACE:
                out.setdefault(f["kind"], {}).setdefault(e["top"][0]["tag"], 0)
                out[f["kind"]][e["top"][0]["tag"]] += 1
                break
    return out


# ============================================================================================ PdM
def eval_pdm(data, labels):
    res = {}
    for m, tag, opt in PDM_SIGNALS:
        a = data[m]
        t = a["t"]
        opt = dict(opt)
        cov = opt.pop("covariates", None)
        stat = opt.pop("stat", "median")
        ser = pdm.prepare(t, a[tag], a[RUNNING_TAG[m]], {c: a[c] for c in cov} if cov else None, stat)
        times = np.arange(t[0] + 15 * DAY, t[-1], PDM_EVERY)
        st = []
        for now in times:
            r = pdm.analyze(t, a[tag], now=now, series=ser, n_boot=0, **opt)
            st.append((now, r["status"], r["rul_days"], r["status"] == "alarm" and r["rul_days"] == 0.0))
        alert = np.array([s in ("warn", "alarm") for _, s, _, _ in st])
        all_f = faults_of(labels, m)
        targets = [f for f in all_f if f["kind"] in PDM_KINDS[m] and f["failure_at"] and f["failure_at"] > times[0]]
        eps = episodes(alert, times, PDM_EVERY)
        tp = fp = 0
        for s, e, _, _ in eps:
            if any(s < fspan(f, t[-1])[1] + MATCH_GRACE and e > f["start"] for f in all_f if f["kind"] != "impeller_wear"):
                tp += 1
            else:
                fp += 1
        found = []
        for f in targets:
            fs, fe = fspan(f, t[-1])
            inside = [x for x in st if fs <= x[0] <= fe]
            first_alert = next((x[0] for x in inside if x[1] in ("warn", "alarm")), None)
            first_watch = next((x[0] for x in inside if x[1] not in ("normal", "insufficient_data")), None)
            warn = next((x for x in inside if x[1] == "warn"), None)
            # the RUL is the time to the threshold, so it is checked against when the signal really crossed it
            crossed = next((x[0] for x in inside if x[3]), None)
            found.append({
                "kind": f["kind"], "found": first_alert is not None,
                "warning_days_before_failure": None if first_alert is None else round((f["failure_at"] - first_alert) / DAY, 2),
                "watch_days_before_failure": None if first_watch is None else round((f["failure_at"] - first_watch) / DAY, 2),
                "threshold_crossed_days_before_failure": None if crossed is None else round((f["failure_at"] - crossed) / DAY, 2),
                "rul_error_days_at_first_warn": None if warn is None or warn[2] is None or crossed is None else
                round((warn[0] + warn[2] * DAY - crossed) / DAY, 2),
            })
        weeks = (times[-1] - times[0]) / WEEK
        res[f"{m}.{tag}"] = {"alerts": len(eps), "tp": tp, "fp": fp, "precision": tp / len(eps) if eps else None,
                             "false_per_week": fp / weeks, "faults": found}
    return res


# ============================================================================================ golden batch
GOLD_TAGS = ["MainForce", "TabletWeight", "EjectionForce", "TurretSpeed"]
# Fault level that makes a batch "bad". Punch wear at 0.25 already raises ejection force by ~11 % for the whole
# batch, which an engineer would want to see; batches with wear 0.05-0.25 are reported separately ("early wear").
GOLD_BAD = {"feeder_starvation": 0.3, "sticking": 0.3, "punch_wear": 0.25}
GOLD_K, GOLD_MIN_OUT = 3.5, 0.10   # chosen on the tuning set (3.0/0.05 flagged ~15 % of clean batches)


def batch_truth(b, faults, step=60.0, levels=None):
    """Bad if a fault is above its level for >= 10 minutes inside the batch."""
    from sim.plant import Fault
    kinds = []
    for f in faults:
        if f["kind"] not in GOLD_BAD:
            continue
        F = Fault(f["machine"], f["kind"], f["start"], f["ramp"], f["end"], f["severity"])
        ts = np.arange(b["start"], b["end"], step)
        if np.sum([F.level(x) >= (levels or GOLD_BAD)[f["kind"]] for x in ts]) >= 10:
            kinds.append(f["kind"])
    return kinds


def eval_golden(data, labels):
    a = data["PRESS-01"]
    t = a["t"]
    tags = {k: a[k] for k in GOLD_TAGS}
    faults = faults_of(labels, "PRESS-01")
    bs = [b for b in labels["batches"] if b["end"]]
    res = {}
    for prod in sorted({b["product"] for b in bs}):
        pb = [b for b in bs if b["product"] == prod]
        n_fit = int(0.4 * len(pb))
        fit_pool, test = pb[:n_fit], pb[n_fit:]
        # best batches by reject rate (counter delta), label-free like the app; then the cleanest 40 %
        def reject_rate(b):
            m = (t >= b["start"]) & (t < b["end"])
            g, r = a["GoodCount"][m], a["RejectCount"][m]
            made = (g[-1] - g[0]) + (r[-1] - r[0])
            return (r[-1] - r[0]) / made if made > 0 else 1.0
        best = sorted(fit_pool, key=reject_rate)[:max(3, int(0.4 * len(fit_pool)))]
        profs = {b["batch_id"]: golden.profile(t, tags, b["start"], b["end"], a["Running"]) for b in best}
        model = golden.fit(profs, GOLD_TAGS, k=GOLD_K)
        tp = fp = fn = tn = fp_early = 0
        by_kind = {}
        for b in test:
            truth = batch_truth(b, faults)
            try:
                sc = golden.score(model, golden.profile(t, tags, b["start"], b["end"], a["Running"]))
            except ValueError:
                continue
            flag = any(r["out_frac"] >= GOLD_MIN_OUT for r in sc["tags"])
            if truth:
                tp += flag
                fn += not flag
                for k in set(truth):
                    d = by_kind.setdefault(k, [0, 0])
                    d[0] += 1
                    d[1] += flag
            else:
                fp += flag
                tn += not flag
                fp_early += flag and bool(batch_truth(b, faults, levels={"feeder_starvation": 9, "sticking": 9, "punch_wear": 0.05}))
        res[prod] = {"golden_batches": len(best), "test_batches": tp + fp + fn + tn, "bad_batches": tp + fn,
                     "tp": tp, "fp": fp, "fn": fn, "tn": tn,
                     "precision": tp / (tp + fp) if tp + fp else None, "recall": tp / (tp + fn) if tp + fn else None,
                     "false_flag_rate_good_batches": fp / (fp + tn) if fp + tn else None,
                     "false_flags_with_early_wear": fp_early,
                     "recall_by_kind": {k: f"{v[1]}/{v[0]}" for k, v in by_kind.items()}}
    return res


# ============================================================================================ importance
def eval_importance(data, labels):
    res = {}
    for m in MACHINE_TAGS:
        a = data[m]
        tags = {k: v for k, v in a.items() if k in MACHINE_TAGS[m]}
        ev = faults_of(labels, m, skip={"impeller_wear"})
        if m == "PRESS-01":
            ev = ev + [{"start": s["start"], "end": s["end"]} for s in labels["stops"]]
        r = importance.rank(a["t"], tags, ev, a[RUNNING_TAG[m]], top=5)
        top5 = [x["tag"] for x in r["tags"]]
        res[m] = {"model_auc": None if r["model_auc"] is None else round(r["model_auc"], 3), "top5": top5,
                  "expected_in_top5": sum(x in EXPECTED_TAGS[m] for x in top5),
                  "reasons": [x["reason"] for x in r["tags"][:3]]}
    return res


def run(path):
    data, labels = load(path)
    t0 = time.time()
    out = {"days": labels["days"], "mspc": eval_mspc(data, labels), "pdm": eval_pdm(data, labels),
           "golden": eval_golden(data, labels), "importance": eval_importance(data, labels)}
    out["seconds"] = round(time.time() - t0, 1)
    return out


def fmt(x, nd=2):
    return "-" if x is None else (f"{x:.{nd}f}" if isinstance(x, float) else str(x))


def report(test, tune) -> str:
    L = ["# ML validation (simulated plant, labelled faults)", "",
         f"Held-out test set: {test['days']} days (generator seed 99, fault seed 13), never used for tuning.",
         f"Tuning set: {tune['days']} days (seed 11, fault seed 7). All numbers are from `python -m ml.validate`.",
         "Simulated data is cleaner than a real plant: these numbers are an upper bound, not a promise.", "",
         "## 1. Anomaly detection (PCA-MSPC T²/SPE, Isolation Forest), 5-minute windows, running only",
         f"Model fitted on the first {MSPC_TRAIN_DAYS} days (labelled faults skipped), press: one model per product.",
         f"Alarm = {MSPC_K} of the last {MSPC_N} windows over a limit. Faults starting in the fit period are not scored.",
         "Jams (stops) are not scored here: the machine state shows them directly.", "",
         "| Machine | Method | Alarms | Precision | Recall | False alarms / week | Time in false alarm | Recall by fault (found/n, median delay) |",
         "|---|---|---|---|---|---|---|---|"]
    for name, res in (("test", test), ("tune", tune)):
        if name == "tune":
            L += ["", "Tuning set, same table:", "", "| Machine | Method | Alarms | Precision | Recall | False alarms / week | Time in false alarm | Recall by fault |", "|---|---|---|---|---|---|---|---|"]
        for m, r in res["mspc"].items():
            for meth in ("mspc", "iforest", "both"):
                x = r[meth]
                bk = "; ".join(f"{k} {v['found']}/{v['n']} ({fmt(v['median_delay_min'], 0)} min)" for k, v in x["by_kind"].items())
                L.append(f"| {m} | {meth} | {x['episodes']} | {fmt(x['precision'])} | {fmt(x['recall'])} | {fmt(x['false_per_week'], 1)} | {fmt(100 * x['false_alarm_time_share'], 1)} % | {bk} |")
    L += ["", "Tag named first by the contribution plot, per fault kind (test set):", ""]
    for m, r in test["mspc"].items():
        for k, v in r["mspc"].get("top_tag_by_kind", {}).items():
            L.append(f"- {m} {k}: " + ", ".join(f"{tg} x{c}" for tg, c in sorted(v.items(), key=lambda z: -z[1])))
    L += ["", "## 2. Predictive maintenance (trend + RUL), evaluated every 6 h using only past data", "",
          "| Signal | Alerts (warn/alarm) | Precision | False alerts / week | Per fault: first warn/alarm, days before failure (first 'watch'); RUL error at first warn vs real threshold crossing |",
          "|---|---|---|---|---|"]
    for name, res in (("test", test), ("tune", tune)):
        if name == "tune":
            L += ["", "Tuning set:", "", "| Signal | Alerts | Precision | False / week | Per fault |", "|---|---|---|---|---|"]
        for s, r in res["pdm"].items():
            pf = "; ".join(f"{f['kind']}: " + (f"{fmt(f['warning_days_before_failure'], 1)} d ({fmt(f['watch_days_before_failure'], 1)} d), RUL err {fmt(f['rul_error_days_at_first_warn'], 1)} d" if f["found"] else "MISSED")
                           for f in r["faults"]) or "no degradation fault in period"
            L.append(f"| {s} | {r['alerts']} | {fmt(r['precision'])} | {fmt(r['false_per_week'], 2)} | {pf} |")
    L += ["", "## 3. Golden batch (DTW + bands), batch level, press", "",
          "| Product | Golden | Test batches | Bad | Precision | Recall | Good batches flagged (of them early wear) | Recall by fault |",
          "|---|---|---|---|---|---|---|---|"]
    for name, res in (("test", test), ("tune", tune)):
        if name == "tune":
            L += ["", "Tuning set:", "", "| Product | Golden | Test | Bad | Precision | Recall | False flag | By fault |", "|---|---|---|---|---|---|---|---|"]
        for p, r in res["golden"].items():
            L.append(f"| {p} | {r['golden_batches']} | {r['test_batches']} | {r['bad_batches']} | {fmt(r['precision'])} | {fmt(r['recall'])} | "
                     f"{r['fp']} = {fmt(r['false_flag_rate_good_batches'])} ({r['false_flags_with_early_wear']}) | {', '.join(f'{k} {v}' for k, v in r['recall_by_kind'].items())} |")
    L += ["", "## 4. Important tags (top 5 per machine, test set)", "",
          "| Machine | Model AUC (later data) | Top 5 | Physically expected in top 5 |", "|---|---|---|---|"]
    for m, r in test["importance"].items():
        L.append(f"| {m} | {fmt(r['model_auc'], 3)} | {', '.join(r['top5'])} | {r['expected_in_top5']}/5 |")
    L += ["", "Example reasons (test set):", ""]
    for m, r in test["importance"].items():
        for x in r["reasons"]:
            L.append(f"- {m}: {x}")
    return "\n".join(L) + "\n"


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--tune", default="data/hist120")
    ap.add_argument("--test", default="data/hist_test")
    ap.add_argument("--out", default="ml/VALIDATION.md")
    ap.add_argument("--json", default=None)
    a = ap.parse_args()
    tune = run(a.tune)
    test = run(a.test)
    if a.json:
        json.dump({"tune": tune, "test": test}, open(a.json, "w"), indent=1, default=float)
    txt = report(test, tune)
    open(a.out, "w").write(txt)
    print(txt)
    print(f"tune {tune['seconds']} s, test {test['seconds']} s")
