"""DEV ONLY: back-fill the dev database with simulated history (same physics as the live simulators) so trends,
reports and ML have weeks of data. Ends where the live data begins. Writes as the owner with COPY, marks every
hour for the rollup job and leaves a note in the audit trail and retention log saying it is simulated.

  MIGRATION_DATABASE_URL=... python -m sim.backfill --days 45 --dt 60
"""
from __future__ import annotations

import argparse
import json
import os
import time

import psycopg

from .generate import generate
from .plant import DAY

TEXT_TAGS = ("PRESS-01.BatchId", "PRESS-01.Product")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=45)
    ap.add_argument("--dt", type=float, default=60.0)
    a = ap.parse_args()
    url = os.environ["MIGRATION_DATABASE_URL"]
    with psycopg.connect(url) as db:
        tags = dict(db.execute("select name, id from tags where kind = 'source'").fetchall())
        first = db.execute("select min(ts) from samples").fetchone()[0]
        end = (first.timestamp() if first else time.time()) - 60
        t0 = float(int((end - a.days * DAY) // 60) * 60)
        days = int((end - t0) // DAY)
        print(f"generating {days} days ending {time.ctime(end)}")
        ts, cols, labels = generate(days, a.dt, t0=t0, seed=31, fault_seed=17)
        keep = ts < end
        db.execute("select ensure_partitions_range(to_timestamp(%s)::date, to_timestamp(%s)::date)", (t0, end))
        n = 0
        with db.cursor().copy("copy samples (tag_id, ts, value, text_value, quality) from stdin") as cp:
            for machine, arr in cols.items():
                for name, v in arr.items():
                    tid = tags.get(f"{machine}.{name}")
                    if tid is None:
                        continue
                    for t, x in zip(ts[keep], v[keep]):
                        cp.write_row((tid, _ts(t), float(x), None, 0))
                        n += 1
            for b in labels["batches"]:
                for name, val in (("PRESS-01.BatchId", b["batch_id"]), ("PRESS-01.Product", b["product"])):
                    tid = tags.get(name)
                    if tid is None or b["start"] >= end:
                        continue
                    cp.write_row((tid, _ts(b["start"]), None, val, 0))
                    if b["end"] and b["end"] < end:
                        cp.write_row((tid, _ts(b["end"]), None, "", 0))
                    n += 2
        db.execute("""insert into rollup_dirty (tag_id, hour)
                      select t.id, h from tags t, generate_series(date_trunc('hour', to_timestamp(%s)), to_timestamp(%s), interval '1 hour') h
                      where t.kind = 'source' on conflict do nothing""", (t0, end))
        note = {"simulated": True, "from": t0, "to": end, "rows": n, "faults": labels["faults"]}
        db.execute("insert into retention_log (what, detail) values ('dev_backfill_simulated', %s)", (json.dumps(note),))
        db.execute("insert into audit_log (actor_name, action, object_type, new_value, reason) values "
                   "('dev script', 'dev.backfill', 'samples', %s, 'DEV ONLY: simulated history for development and demo')",
                   (json.dumps({k: v for k, v in note.items() if k != 'faults'}),))
        os.makedirs("data", exist_ok=True)
        json.dump(labels, open("data/backfill_labels.json", "w"))
        print(f"{n} rows written")


def _ts(t: float):
    import datetime as dt
    return dt.datetime.fromtimestamp(float(t), dt.timezone.utc)


if __name__ == "__main__":
    main()
