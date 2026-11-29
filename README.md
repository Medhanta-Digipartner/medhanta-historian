# Medhanta Historian

Plant data historian for pharmaceutical plants, a Medhanta platform product: it collects machine data over OPC UA,
Modbus TCP and MQTT/Sparkplug B, keeps it (PostgreSQL, append-only raw data plus 1-minute and 1-hour summaries) and
shows live machines, trends, alarms, batches and reports, with explainable ML (important tags, PCA-MSPC anomaly
detection with contributions, wear / remaining-life warnings, golden batch).

Principles: read-only to machines (no write path exists), store-and-forward so a network drop loses nothing, source
timestamp and quality on every value, raw data never edited, config changes audited, e-signature where GMP needs it
(limits, model approval, action alarms), sign-on and people from Medhanta core, machines from Medhanta master data.

| Part | Folder |
|---|---|
| App (Fastify + React) | `server/`, `web/`, `shared/`, `db/migrations/` |
| ML worker (Python, CPU only: numpy, scipy, scikit-learn) | `ml/` (validation on simulated data: `ml/VALIDATION.md`) |
| Collector ("edge agent", Python) | `edge/` |
| Simulated plant (3 machines on real protocols) and history generator | `sim/` |
| Images | `ops/Dockerfile` (app), `ml/Dockerfile`, `edge/Dockerfile` (collector; simulated plant on the demo only) |

## Development
```
npm install
python3 -m venv .venv && .venv/bin/pip install -r ml/requirements.txt -r edge/requirements.txt pytest pytest-asyncio
# a PostgreSQL 17 with an owner login; see scripts/dev.env.sh for the settings it reads
npm run typecheck && npm test                     # server tests (rule IDs PL-01, PL-05, PL-06, PL-08 ...)
cd ml && ../.venv/bin/python -m pytest -q         # ML tests
.venv/bin/python -m pytest -q -c edge/tests/pytest.ini edge/tests
.venv/bin/python -m sim.serve --demo              # the simulated plant on 127.0.0.1 (OPC UA 4840, Modbus 15020, MQTT 1883)
```
`scripts/dev-server.ts` runs the app with a development stand-in for core's sign-on (never used in production).

All demo data is simulated; machine names and people in it are invented.
