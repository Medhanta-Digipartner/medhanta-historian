"""DEMO ONLY: back-fill simulated history through the app's own collector API (/edge/v1/samples), so a new demo
installation shows weeks of trends, batches and ML on day one. Runs inside the bundled collector when the app's
config says `seedUntil` (the app says so only on a demo installation, for the bundled collector, before any history
exists). Same physics as the live simulators; the faults in it are listed in the app log line it writes.
"""
from __future__ import annotations

import logging
import time

import httpx

from sim.generate import generate
from sim.plant import DAY, demo_schedule

log = logging.getLogger("seed")
KIND_MACHINE = {"opcua": "PRESS-01", "modbus": "AHU-03", "mqtt": "PUMP-07"}   # which simulated machine each connection is


def ref_name(kind: str, ref: str) -> str:
    """The simulator's tag name inside a source reference (OPC UA node id, register name, Sparkplug metric path)."""
    if kind == "opcua":
        return ref.rsplit(".", 1)[-1]
    if kind == "mqtt":
        return ref.rsplit("/", 1)[-1]
    return ref


async def seed_history(http: httpx.AsyncClient, url: str, cfg: dict, until_ms: int, days: int = 45, dt: float = 60.0):
    t_end = until_ms / 1000.0
    t0 = float(int((t_end - days * DAY) // 60) * 60)
    days_n = int((t_end - t0) // DAY)
    log.info("demo history: generating %d days up to %s", days_n, time.ctime(t_end))
    import asyncio
    # CPU-heavy: run off the event loop so the live collection keeps going meanwhile
    # same clock-fixed fault schedule as the live simulators, so history and live data join up
    ts, cols, labels = await asyncio.to_thread(generate, days_n, dt, t0, 31, 17, demo_schedule(t0, t_end))
    rows: list[list] = []
    sent = 0

    async def flush(force=False):
        nonlocal rows, sent
        while rows and (force or len(rows) >= 5000):
            chunk, rows = rows[:5000], rows[5000:]
            for attempt in range(10):
                try:
                    r = await http.post(f"{url}/edge/v1/samples", json={"samples": chunk})
                    r.raise_for_status()
                    sent += len(chunk)
                    break
                except Exception as e:     # app restarting: wait and retry, never drop
                    log.warning("seed post failed (%s), retrying", e)
                    import asyncio
                    await asyncio.sleep(min(30, 2 ** attempt))

    for c in cfg["connections"]:
        machine = KIND_MACHINE.get(c["kind"])
        arr = cols.get(machine, {})
        for tag in c["tags"]:
            name = ref_name(c["kind"], tag["source_ref"])
            if name in ("BatchId", "Product"):
                key = "batch_id" if name == "BatchId" else "product"
                for b in labels["batches"]:
                    if b["start"] * 1000 < until_ms:
                        rows.append([tag["id"], int(b["start"] * 1000), None, b[key], 0, None])
                    if b["end"] and b["end"] * 1000 < until_ms:
                        rows.append([tag["id"], int(b["end"] * 1000), None, "", 0, None])
                continue
            v = arr.get(name)
            if v is None:
                continue
            for t, x in zip(ts, v):
                if t * 1000 >= until_ms:
                    break
                rows.append([tag["id"], int(t * 1000), float(x), None, 0, None])
            await flush()
    await flush(force=True)
    log.info("demo history: %d values sent; simulated faults: %s", sent,
             ", ".join(f"{f['machine']} {f['kind']}" for f in labels["faults"] if f["kind"] in ("punch_wear", "bearing_wear", "filter_clog")))
    return sent
