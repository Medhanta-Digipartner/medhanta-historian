# Historian ML worker

CPU only: numpy, scipy, scikit-learn. No neural networks. Every result carries its reason.

| Module | What it does |
|---|---|
| `features.py` | window statistics (rollups), running masks, persistence rule, 7-day causal baseline |
| `importance.py` | "which tags matter": alive score + mutual information + permutation importance, one-line reason |
| `mspc.py` | PCA-MSPC (Hotelling T², SPE with F / Jackson-Mudholkar limits, contributions) + Isolation Forest (trees as JSON) |
| `pdm.py` | degradation trend, CUSUM onset, exponential/linear fit, RUL with block-bootstrap range, sensor check |
| `golden.py` | golden batch: best batches, DTW alignment (Sakoe-Chiba band), median ± k robust sd bands, batch score |
| `soft.py` | soft sensor: PLS on batch running means -> lab result, held-out validation, conformal 90 % interval, T²/SPE applicability |
| `app.py` | stateless HTTP API (`/importance`, `/mspc/fit`, `/mspc/score`, `/pdm`, `/golden/fit`, `/golden/score`, `/soft/fit`, `/soft/score`, `/health`) |
| `validate.py` | honest scoring on simulated data with labelled faults → `VALIDATION.md` |
| `validate_soft.py` | soft-sensor validation (simulated lab, `sim/lab.py`) → `VALIDATION.md` section 6 |

Models are plain JSON (no pickles): the app stores them versioned and signed.

```
.venv/bin/uvicorn ml.app:app --host 127.0.0.1 --port 8133
cd ml && ../.venv/bin/python -m pytest -q
.venv/bin/python -m ml.validate        # needs data/hist120 and data/hist_test (python -m sim.generate)
```
