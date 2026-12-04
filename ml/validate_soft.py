"""Honest validation of the soft sensor (C6) on the simulated press with simulated lab results (sim/lab.py).

  python -m ml.validate_soft --tune data/hist120 --test data/hist_test

Prints the markdown of section 6 of ml/VALIDATION.md. Three checks per product and test:
  a. the app's own check: last 25 % of the tuning batches held out (what the model card shows before approval);
  b. a separate simulated run (other seeds, never used for anything else): model fitted on all tuning batches;
  c. real time: the same held-out run, predicted from the first 1, 2 and 3 hours of each batch only.
"""
from __future__ import annotations

import argparse

import numpy as np

from sim.generate import load
from sim.lab import SPEC, lab_results

from . import soft
from .features import MACHINE_TAGS, RUNNING_TAG

H = 3600.0
NAMES = MACHINE_TAGS["PRESS-01"]


def spec_of(text):
    import re
    m = re.match(r"^([\d.]+)\s*to\s*([\d.]+)", text)
    if m:
        return {"lo": float(m[1]), "hi": float(m[2])}
    m = re.match(r"^NLT\s*([\d.]+)", text)
    return {"lo": float(m[1]), "hi": None} if m else {"lo": None, "hi": None}


def batches(path, hours=None):
    data, labels = load(path)
    a = data["PRESS-01"]
    t, run = a["t"], a[RUNNING_TAG["PRESS-01"]]
    tags = {n: a[n].astype(float) for n in NAMES}
    prods = sorted({b["product"] for b in labels["batches"]}, key=lambda p: ("PARA500", "MET850").index(p) if p in ("PARA500", "MET850") else 9)
    out = []
    for b in labels["batches"]:
        if not b["end"]:
            continue
        full, n = soft.batch_features(t, tags, run, b["start"], b["end"], NAMES)
        if n < soft.MIN_MINUTES:
            continue
        r = prods.index(b["product"]) % 2
        lab = lab_results(b["batch_id"], r, full[NAMES.index("MainForce")])
        part = {}
        for h in hours or []:
            f, m = soft.batch_features(t, tags, run, b["start"], min(b["end"], b["start"] + h * H), NAMES)
            part[h] = f if m >= soft.MIN_MINUTES else None
        out.append({"id": b["batch_id"], "product": b["product"], "recipe": r, "x": full, "lab": lab, "part": part})
    return out


def metrics(y, p, hw, spec):
    y, p = np.asarray(y), np.asarray(p)
    e = y - p
    sst = np.sum((y - y.mean()) ** 2)
    act = np.array([soft.in_spec(v, spec["lo"], spec["hi"]) for v in y])
    prd = np.array([soft.in_spec(v, spec["lo"], spec["hi"]) for v in p])
    near = np.array([soft.in_spec(v - hw, spec["lo"], spec["hi"]) and soft.in_spec(v + hw, spec["lo"], spec["hi"]) for v in p])
    return {"near_caught": int((~act & ~near).sum()), "near_false": int((act & ~near).sum()),"n": len(y), "rmse": float(np.sqrt(np.mean(e ** 2))), "bias": float(np.mean(-e)), "r2": float(1 - np.sum(e ** 2) / sst),
            "cover": float(np.mean(np.abs(e) <= hw)), "agree": float(np.mean(act == prd)), "out": int((~act).sum()),
            "caught": int((~act & ~prd).sum()), "false": int((act & ~prd).sum())}


def main(tune, test):
    tr = batches(tune)
    te = batches(test, hours=[1, 2, 3])
    lines = ["## 6. Soft sensors (predicted lab result from process tags), press, simulated lab", "",
             "Lab truth from sim/lab.py (DEMO physics: hardness follows the mean main compression force to the power 1.5 plus a",
             "3.5 % batch granule effect the press does not measure and 2 % lab error; dissolution falls 0.45 % per 1 % of",
             "extra hardness plus lot and lab noise). Features: running means of the 7 press process tags. PLS, components by",
             "blocked 5-fold CV. Interval = 90 % conformal half-width from CV errors.", "",
             "a. App check (what the model card shows): last 25 % of the tuning run held out.", "",
             "| Product | Test | Batches train/test | Comp. | RMSE | Bias | R² | Skill vs average | 90 % interval ± | Inside | Spec call agrees | Out-of-spec caught | False out | Passed |",
             "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for prod in sorted({b["product"] for b in tr}):
        rows = [b for b in tr if b["product"] == prod]
        for key in ("hardness", "dissolution"):
            spec = spec_of(SPEC[key][rows[0]["recipe"]])
            m = soft.fit(np.vstack([b["x"] for b in rows]), [b["lab"][key] for b in rows], NAMES, [b["id"] for b in rows], spec)
            v = m["validation"]
            lines.append(f"| {prod} | {key} | {v['n_train']}/{v['n_test']} | {v['components']} | {v['rmse']:.2f} | {v['bias']:+.2f} | {v['r2']:.2f} | "
                         f"{v['skill']:.2f} | {v['halfwidth']:.2f} | {v['coverage'] * 100:.0f} % | {v['spec_agree'] * 100:.0f} % | "
                         f"{v['out_caught']}/{v['out_actual']} | {v['false_out']} | {'yes' if v['passed'] else 'NO'} |")
    lines += ["", "b. Separate simulated run (90 days, other seeds), model fitted on all tuning batches; c. same run, real time.", "",
              "| Product | Test | Batches | RMSE | Bias | R² | Inside 90 % | Spec call agrees | Out-of-spec caught | False out | Caught / false when near counts | RMSE after 1 h / 2 h / 3 h | Inside after 1 h / 2 h / 3 h |",
              "|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for prod in sorted({b["product"] for b in tr}):
        rows = [b for b in tr if b["product"] == prod]
        tst = [b for b in te if b["product"] == prod]
        for key in ("hardness", "dissolution"):
            spec = spec_of(SPEC[key][rows[0]["recipe"]])
            m = soft.fit(np.vstack([b["x"] for b in rows]), [b["lab"][key] for b in rows], NAMES, [b["id"] for b in rows], spec)
            y = [b["lab"][key] for b in tst]
            p = [soft.score(m, dict(zip(NAMES, b["x"])))["pred"] for b in tst]
            k = metrics(y, p, m["halfwidth"], spec)
            rt, ci = [], []
            for h in (1, 2, 3):
                pr = [(b["lab"][key], soft.score(m, dict(zip(NAMES, b["part"][h])))["pred"]) for b in tst if b["part"].get(h) is not None]
                e = np.array([a - c for a, c in pr])
                rt.append(f"{np.sqrt(np.mean(e ** 2)):.2f}")
                ci.append(f"{np.mean(np.abs(e) <= m['halfwidth']) * 100:.0f} %")
            lines.append(f"| {prod} | {key} | {k['n']} | {k['rmse']:.2f} | {k['bias']:+.2f} | {k['r2']:.2f} | {k['cover'] * 100:.0f} % | {k['agree'] * 100:.0f} % | "
                         f"{k['caught']}/{k['out']} | {k['false']} | {k['near_caught']}/{k['out']} / {k['near_false']} | {' / '.join(rt)} | {' / '.join(ci)} |")
    print("\n".join(lines))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--tune", default="data/hist120")
    ap.add_argument("--test", default="data/hist_test")
    a = ap.parse_args()
    main(a.tune, a.test)
