"""Collector ("edge agent"): reads machines, buffers on disk, forwards to the historian app.

  HISTORIAN_URL=http://127.0.0.1:8131 COLLECTOR_NAME=edge-1 COLLECTOR_KEY_FILE=/path/key python -m edge.collector

Principles:
  * READ-ONLY to machines. OPC UA: read/subscribe/browse only. Modbus: function codes 3/4 only (edge/modbus.py has no
    write function). MQTT: subscribe only - it never publishes, so no Sparkplug NCMD/rebirth request is ever sent;
    metrics announced before the collector started are learned at the device's next birth.
  * Nothing is lost on a network drop: every value goes first into a local SQLite buffer (WAL); the forwarder sends
    the oldest rows and deletes them only after the app confirmed them. The app ignores duplicates, so a resend is safe.
  * Every value keeps its source timestamp and quality (0 good, 1 uncertain, 2 bad) plus the source's own status code.
    A lost connection writes one bad-quality point per tag so the gap is visible on the trend.
  * Deadband per tag (absolute or % of last value) is the only compression; a value is still stored at least every
    MAX_SILENCE_S so a flat signal is not mistaken for a dead one.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import sqlite3
import time
from dataclasses import dataclass, field

import httpx

from . import sparkplug as spb
from .modbus import ModbusError, ModbusReader, RegisterEntry, blocks

VERSION = "0.1.0"
MAX_SILENCE_S = 600
log = logging.getLogger("collector")

GOOD, UNCERTAIN, BAD = 0, 1, 2


def now_ms() -> int:
    return int(time.time() * 1000)


# --------------------------------------------------------------------------------------------- buffer
class Buffer:
    def __init__(self, path: str):
        self.db = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
        self.db.execute("pragma journal_mode=wal")
        self.db.execute("pragma synchronous=normal")
        self.db.execute("create table if not exists buf (id integer primary key autoincrement, tag integer not null, "
                        "ts integer not null, v real, txt text, q integer not null, st integer)")
        # Rows the app refused (bad request) are kept here, never dropped and never blocking newer values.
        self.db.execute("create table if not exists refused (id integer primary key, tag integer, ts integer, v real, txt text, "
                        "q integer, st integer, why text, at integer)")

    def add(self, rows: list[tuple]):
        if rows:
            self.db.executemany("insert into buf (tag, ts, v, txt, q, st) values (?,?,?,?,?,?)", rows)

    def oldest(self, n: int) -> list[tuple]:
        return self.db.execute("select id, tag, ts, v, txt, q, st from buf order by id limit ?", (n,)).fetchall()

    def refuse(self, rows: list[tuple], why: str):
        self.db.executemany("insert or ignore into refused values (?,?,?,?,?,?,?,?,?)", [r + (why[:300], now_ms()) for r in rows])
        self.drop_upto(rows[-1][0])

    def drop_upto(self, last_id: int):
        self.db.execute("delete from buf where id <= ?", (last_id,))

    def stats(self) -> tuple[int, int | None]:
        n, oldest = self.db.execute("select count(*), min(ts) from buf").fetchone()
        return n, oldest


# --------------------------------------------------------------------------------------------- deadband
@dataclass
class TagCfg:
    id: int
    ref: str
    scan_ms: int
    deadband: float
    deadband_pct: bool
    data_type: str
    last_v: object = None
    last_q: int = -1
    last_ts: int = 0

    def keep(self, v, q: int, ts: int) -> bool:
        """Deadband filter: store on quality change, on a change beyond the deadband, or after MAX_SILENCE_S."""
        if q != self.last_q or self.last_v is None or ts - self.last_ts >= MAX_SILENCE_S * 1000:
            return True
        if ts - self.last_ts < self.scan_ms * 0.5:          # faster than its scan rate: drop
            return False
        if not isinstance(v, (int, float)) or isinstance(v, bool) or not isinstance(self.last_v, (int, float)):
            return v != self.last_v
        band = abs(self.last_v) * self.deadband / 100.0 if self.deadband_pct else self.deadband
        return abs(v - self.last_v) > band if band > 0 else v != self.last_v

    def row(self, v, q: int, ts: int, status: int | None):
        self.last_v, self.last_q, self.last_ts = v, q, ts
        if isinstance(v, bool):
            return (self.id, ts, 1.0 if v else 0.0, None, q, status)
        if isinstance(v, (int, float)):
            return (self.id, ts, float(v), None, q, status)
        if v is None:
            return (self.id, ts, None, None, q, status)
        return (self.id, ts, None, str(v)[:500], q, status)


@dataclass
class ConnState:
    id: int
    state: str = "connecting"
    since: int = field(default_factory=now_ms)
    last_error: str | None = None
    last_value_at: int | None = None
    detail: dict = field(default_factory=dict)

    def set(self, state: str, err: str | None = None):
        if state != self.state:
            self.state, self.since = state, now_ms()
        self.last_error = err if state == "error" else self.last_error if state == "connecting" else None

    def as_json(self):
        return {"id": self.id, "state": self.state, "since": self.since, "lastError": self.last_error,
                "lastValueAt": self.last_value_at, "detail": self.detail}


class Source:
    """Base class: one machine connection."""

    def __init__(self, cfg: dict, buf: Buffer):
        self.cfg = cfg
        self.buf = buf
        self.tags = {t["source_ref"]: TagCfg(t["id"], t["source_ref"], t["scan_ms"], t["deadband"], t["deadband_pct"], t["data_type"])
                     for t in cfg["tags"]}
        self.status = ConnState(cfg["id"])

    def emit(self, ref: str, v, q: int, ts: int, status: int | None = None):
        t = self.tags.get(ref)
        if t is None:
            return
        if t.keep(v, q, ts):
            self.buf.add([t.row(v, q, ts, status)])
        if q == GOOD:
            self.status.last_value_at = ts

    def mark_all_bad(self, reason: str, status: int | None = None):
        ts = now_ms()
        rows = [t.row(None, BAD, ts, status) for t in self.tags.values() if t.last_q != BAD]
        self.buf.add(rows)
        if rows:
            log.warning("%s: %s -> %d tags bad", self.cfg["name"], reason, len(rows))

    async def run(self):
        raise NotImplementedError

    async def browse(self) -> list[dict]:
        raise NotImplementedError


# --------------------------------------------------------------------------------------------- OPC UA
def opc_quality(code: int) -> int:
    sev = (code >> 30) & 3          # 00 good, 01 uncertain, 10/11 bad
    return GOOD if sev == 0 else UNCERTAIN if sev == 1 else BAD


class OpcUaSource(Source):
    async def run(self):
        from asyncua import Client, ua
        backoff = 1
        while True:
            try:
                self.status.set("connecting")
                async with Client(self.cfg["endpoint"], timeout=10) as client:
                    self.status.set("connected")
                    backoff = 1
                    period = min([t.scan_ms for t in self.tags.values()] or [1000])
                    handler = self
                    sub = await client.create_subscription(max(100, period), handler)
                    nodes = []
                    for ref in self.tags:
                        try:
                            nodes.append(client.get_node(ref))
                        except Exception as e:
                            log.warning("bad node id %s: %s", ref, e)
                    self._node_ref = {}
                    for ref in self.tags:
                        self._node_ref[client.get_node(ref).nodeid.to_string()] = ref
                    if nodes:
                        await sub.subscribe_data_change(nodes, queuesize=10, sampling_interval=period)
                    while True:      # keep-alive: a read every 10 s notices a dead server
                        await asyncio.sleep(10)
                        await client.get_node(ua.ObjectIds.Server_ServerStatus_CurrentTime).read_value()
            except asyncio.CancelledError:
                raise
            except Exception as e:
                self.status.set("error", f"{e.__class__.__name__}: {e}"[:300])
                self.mark_all_bad("connection lost", 0x80000000)
                await asyncio.sleep(min(backoff, 30))
                backoff *= 2

    # asyncua subscription callback
    def datachange_notification(self, node, val, data):
        dv = data.monitored_item.Value
        ref = self._node_ref.get(node.nodeid.to_string())
        if ref is None:
            return
        code = dv.StatusCode.value if dv.StatusCode else 0
        st = dv.SourceTimestamp or dv.ServerTimestamp
        ts = int(st.timestamp() * 1000) if st else now_ms()
        v = dv.Value.Value if dv.Value is not None else None
        self.emit(ref, v, opc_quality(code), ts, code)

    def status_change_notification(self, status):
        self.status.set("error", f"subscription status {status}")

    async def browse(self) -> list[dict]:
        from asyncua import Client, ua
        out: list[dict] = []
        async with Client(self.cfg["endpoint"], timeout=10) as client:
            async def walk(node, path, depth):
                if depth > 8 or len(out) > 5000:
                    return
                for ch in await node.get_children(refs=ua.ObjectIds.HierarchicalReferences):
                    cls = await ch.read_node_class()
                    name = (await ch.read_browse_name()).Name
                    if cls == ua.NodeClass.Variable:
                        if name in ("EngineeringUnits", "EURange"):
                            continue
                        unit, rng, desc = "", "", ""
                        for p in await ch.get_properties():
                            pn = (await p.read_browse_name()).Name
                            if pn == "EngineeringUnits":
                                pv = await p.read_value()
                                unit = pv.DisplayName.Text if hasattr(pv, "DisplayName") else str(pv)
                            elif pn == "EURange":
                                rng = str(await p.read_value())
                        try:
                            dv = await ch.read_data_value()
                            v = dv.Value.Value
                        except Exception:
                            v = None
                        dt = "bool" if isinstance(v, bool) else "number" if isinstance(v, (int, float)) else "text"
                        try:
                            d = await ch.read_description()
                            desc = d.Text or ""
                        except Exception:
                            pass
                        out.append({"ref": ch.nodeid.to_string(), "name": name, "path": "/".join(path + [name]), "unit": unit,
                                    "dataType": dt, "description": (desc or rng)[:300],
                                    "sample": v if isinstance(v, (int, float, str, bool)) or v is None else str(v)})
                    elif cls in (ua.NodeClass.Object, ua.NodeClass.ObjectType) and name not in ("Server", "Aliases", "Locations"):
                        await walk(ch, path + [name], depth + 1)
            await walk(client.nodes.objects, [], 0)
        return out


# --------------------------------------------------------------------------------------------- Modbus
class ModbusSource(Source):
    """settings: {"unit":1, "poll_ms":2000, "map":[{address,name,type,scale,unit,function,description}], "heartbeat":"Heartbeat"}"""

    def __init__(self, cfg, buf):
        super().__init__(cfg, buf)
        s = cfg.get("settings") or {}
        self.entries = [RegisterEntry(int(e["address"]), e["name"], e["type"], float(e.get("scale", 1)), e.get("unit", ""),
                                      int(e.get("function", 3)), e.get("description", "")) for e in s.get("map", [])]
        self.unit = int(s.get("unit", 1))
        self.poll_ms = int(s.get("poll_ms", 2000))
        self.hb_name = s.get("heartbeat")
        host, _, port = cfg["endpoint"].replace("modbus://", "").partition(":")
        self.host, self.port = host, int(port or 502)

    async def read_all(self, r: ModbusReader) -> dict:
        vals = {}
        for fn, start, cnt, es in blocks(self.entries):
            regs = await r.read(start, cnt, fn)
            for e in es:
                vals[e.name] = e.decode(regs, start)
        return vals

    async def run(self):
        r = ModbusReader(self.host, self.port, self.unit)
        hb_last, hb_same = None, 0
        while True:
            t0 = time.monotonic()
            try:
                vals = await self.read_all(r)
                ts = now_ms()            # Modbus carries no timestamps: the collector stamps the read time
                self.status.set("connected")
                q = GOOD
                if self.hb_name and self.hb_name in vals:
                    hb_same = hb_same + 1 if vals[self.hb_name] == hb_last else 0
                    hb_last = vals[self.hb_name]
                    if hb_same * self.poll_ms >= 5000:        # PLC answers but its program has stopped: values stale
                        q = UNCERTAIN
                    self.status.detail["heartbeatStale"] = q == UNCERTAIN
                for name, v in vals.items():
                    self.emit(name, v, q, ts, None)
            except asyncio.CancelledError:
                await r.close()
                raise
            except (ModbusError, OSError, asyncio.TimeoutError) as e:
                self.status.set("error", str(e)[:300])
                self.mark_all_bad("read failed")
                await r.close()
                await asyncio.sleep(min(10, self.poll_ms / 1000 * 3))
                continue
            await asyncio.sleep(max(0.05, self.poll_ms / 1000 - (time.monotonic() - t0)))

    async def browse(self) -> list[dict]:
        r = ModbusReader(self.host, self.port, self.unit)
        try:
            vals = await self.read_all(r)
        finally:
            await r.close()
        return [{"ref": e.name, "name": e.name, "path": f"{e.function}x{e.address:05d}", "unit": e.unit,
                 "dataType": "bool" if e.type == "bool" else "number", "description": e.description,
                 "sample": vals.get(e.name)} for e in self.entries]


# --------------------------------------------------------------------------------------------- MQTT / Sparkplug B
class MqttSource(Source):
    """settings: {"topic":"spBv1.0/#", "format":"sparkplug"|"json"}.
    Sparkplug refs: "<group>/<edge>/<device>/<metric>". JSON refs: the topic; payload a number or {"value":..,"ts":ms}."""

    def __init__(self, cfg, buf):
        super().__init__(cfg, buf)
        s = cfg.get("settings") or {}
        self.topic = s.get("topic", "spBv1.0/#")
        self.format = s.get("format", "sparkplug")
        host, _, port = cfg["endpoint"].replace("mqtt://", "").partition(":")
        self.host, self.port = host, int(port or 1883)
        self.aliases: dict[str, dict[int, str]] = {}   # device key -> alias -> metric name
        self.seen: dict[str, dict] = {}                # ref -> last metric info (for browse)
        self.last_seq: dict[str, int] = {}
        self.status.detail = {"seqGaps": 0, "waitingBirth": 0}

    def _on_message(self, topic: str, payload: bytes):
        if self.format == "json":
            try:
                p = json.loads(payload)
                v, ts = (p.get("value"), int(p.get("ts", now_ms()))) if isinstance(p, dict) else (p, now_ms())
            except Exception:
                return
            self.seen[topic] = {"ref": topic, "name": topic.split("/")[-1], "path": topic, "unit": "", "dataType": "number", "sample": v}
            self.emit(topic, v, GOOD, ts)
            return
        t = spb.parse_topic(topic)
        if not t or t["type"] in ("NCMD", "DCMD", "STATE"):
            return
        node_key = f"{t['group']}/{t['edge']}"
        dev_key = f"{node_key}/{t['device']}" if t["device"] else node_key
        try:
            p = spb.decode_payload(payload)
        except Exception:
            return
        kind = t["type"]
        if kind in ("NDEATH", "DDEATH"):
            prefix = dev_key + "/" if kind == "DDEATH" else node_key + "/"
            ts = now_ms()
            for ref, tag in self.tags.items():
                if ref.startswith(prefix) and tag.last_q != BAD:
                    self.buf.add([tag.row(None, BAD, ts, None)])
            return
        if p["seq"] is not None:
            last = self.last_seq.get(node_key)
            if last is not None and kind not in ("NBIRTH",) and p["seq"] != (last + 1) % 256:
                self.status.detail["seqGaps"] += 1
            self.last_seq[node_key] = p["seq"]
        if kind in ("NBIRTH", "DBIRTH"):
            self.aliases[dev_key] = {m["alias"]: m["name"] for m in p["metrics"] if m["alias"] is not None and m["name"]}
        amap = self.aliases.get(dev_key, {})
        for m in p["metrics"]:
            name = m["name"] or amap.get(m["alias"])
            if not name:
                self.status.detail["waitingBirth"] += 1
                continue
            if name in ("bdSeq",) or name.startswith("Node Control/"):
                continue
            ref = f"{dev_key}/{name}"
            ts = int(m["timestamp"] or p["timestamp"] or now_ms())
            v = None if m["is_null"] else m["value"]
            dt = "bool" if isinstance(v, bool) else "number" if isinstance(v, (int, float)) else "text"
            self.seen[ref] = {"ref": ref, "name": name, "path": dev_key, "unit": "", "dataType": dt, "sample": v}
            self.emit(ref, v, GOOD if v is not None else BAD, ts)

    async def run(self):
        import paho.mqtt.client as mqtt
        loop = asyncio.get_running_loop()
        q: asyncio.Queue = asyncio.Queue(maxsize=50000)
        c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"historian-{self.cfg['id']}-{os.getpid()}")

        def on_connect(cl, _u, _f, rc, _p=None):
            if not rc.is_failure:
                cl.subscribe(self.topic, qos=1)
                loop.call_soon_threadsafe(self.status.set, "connected")

        def on_disconnect(_cl, _u, _f, rc, _p=None):
            loop.call_soon_threadsafe(self.status.set, "error", f"disconnected ({rc})")
            loop.call_soon_threadsafe(self.mark_all_bad, "broker lost")

        def on_message(_cl, _u, msg):
            loop.call_soon_threadsafe(q.put_nowait, (msg.topic, msg.payload))

        c.on_connect, c.on_disconnect, c.on_message = on_connect, on_disconnect, on_message
        c.reconnect_delay_set(1, 30)
        self.status.set("connecting")
        c.connect_async(self.host, self.port, keepalive=30)
        c.loop_start()
        try:
            while True:
                topic, payload = await q.get()
                self._on_message(topic, payload)
        finally:
            c.loop_stop()
            c.disconnect()

    async def browse(self) -> list[dict]:
        return sorted(self.seen.values(), key=lambda x: x["ref"])


KINDS = {"opcua": OpcUaSource, "modbus": ModbusSource, "mqtt": MqttSource}


# --------------------------------------------------------------------------------------------- main
class Collector:
    def __init__(self, url: str, name: str, key: str, buffer_path: str):
        self.url = url.rstrip("/")
        self.http = httpx.AsyncClient(timeout=20, headers={"authorization": f"Bearer {name}:{key}"})
        self.buf = Buffer(buffer_path)
        self.version = None
        self.sources: dict[int, Source] = {}
        self.tasks: dict[int, asyncio.Task] = {}
        self.forwarded = 0
        self.seeding = False

    async def apply_config(self, cfg: dict):
        if cfg["version"] == self.version:
            return
        log.info("config %s: %d connections", cfg["version"], len(cfg["connections"]))
        old = {i: s for i, s in self.sources.items()}
        for t in self.tasks.values():
            t.cancel()
        self.tasks, self.sources = {}, {}
        for c in cfg["connections"]:
            src = KINDS[c["kind"]](c, self.buf)
            if c["id"] in old:          # keep deadband memory across a reload
                for ref, t in src.tags.items():
                    o = old[c["id"]].tags.get(ref)
                    if o:
                        t.last_v, t.last_q, t.last_ts = o.last_v, o.last_q, o.last_ts
            self.sources[c["id"]] = src
            self.tasks[c["id"]] = asyncio.create_task(src.run(), name=f"src-{c['id']}")
        self.version = cfg["version"]

    async def config_loop(self):
        while True:
            try:
                r = await self.http.get(f"{self.url}/edge/v1/config")
                r.raise_for_status()
                cfg = r.json()
                await self.apply_config(cfg)
                if cfg.get("seedUntil") and os.environ.get("HISTORIAN_DEMO") == "1" and not self.seeding:
                    from .seed import seed_history       # demo installation only: simulated history via the same API
                    self.seeding = True
                    asyncio.create_task(seed_history(self.http, self.url, cfg, int(cfg["seedUntil"])))
                for job in (await self.http.get(f"{self.url}/edge/v1/jobs")).json():
                    asyncio.create_task(self.do_browse(job))
            except Exception as e:
                log.warning("config pull failed: %s", e)   # keep collecting with the config we have
            await asyncio.sleep(10)

    async def do_browse(self, job: dict):
        src = self.sources.get(job["connectionId"])
        body = {"error": None, "items": []}
        try:
            if src is None:
                raise RuntimeError("connection not active on this collector")
            body["items"] = await asyncio.wait_for(src.browse(), 120)
        except Exception as e:
            body["error"] = f"{e.__class__.__name__}: {e}"[:500]
        for it in body["items"]:
            s = it.get("sample")
            if isinstance(s, float) and (s != s or s in (float("inf"), float("-inf"))):
                it["sample"] = None
        try:
            await self.http.post(f"{self.url}/edge/v1/jobs/{job['id']}", json=body)
        except Exception as e:
            log.warning("browse result not sent: %s", e)

    async def forward_loop(self):
        backoff, size = 1, 5000
        while True:
            rows = self.buf.oldest(size)
            if not rows:
                await asyncio.sleep(1)
                continue
            try:
                r = await self.http.post(f"{self.url}/edge/v1/samples",
                                         json={"samples": [[t, ts, v, txt, q, st] for (_i, t, ts, v, txt, q, st) in rows]})
                if r.status_code == 400:
                    # A refused batch must not block newer values: shrink the batch until the bad row is alone,
                    # then park it in the 'refused' table (kept, visible, never silently dropped).
                    if len(rows) == 1:
                        log.error("app refused a value (kept in 'refused'): %s", r.text[:200])
                        self.buf.refuse(rows, r.text)
                    size = max(1, len(rows) // 2)
                    continue
                r.raise_for_status()
                self.buf.drop_upto(rows[-1][0])
                self.forwarded += len(rows)
                backoff, size = 1, min(5000, size * 2)
                if len(rows) < 1000:
                    await asyncio.sleep(1)
            except Exception as e:
                log.warning("forward failed (%s); %d rows kept in buffer", e.__class__.__name__, self.buf.stats()[0])
                await asyncio.sleep(min(backoff, 30))
                backoff *= 2

    async def status_loop(self):
        while True:
            await asyncio.sleep(10)
            n, oldest = self.buf.stats()
            try:
                await self.http.post(f"{self.url}/edge/v1/status", json={
                    "version": VERSION, "bufferRows": n, "bufferOldest": oldest,
                    "connections": [s.status.as_json() for s in self.sources.values()]})
            except Exception:
                pass

    async def run(self):
        await asyncio.gather(self.config_loop(), self.forward_loop(), self.status_loop())


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
    for noisy in ("asyncua", "httpx"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
    key = os.environ.get("COLLECTOR_KEY") or open(os.environ["COLLECTOR_KEY_FILE"]).read().strip()
    c = Collector(os.environ.get("HISTORIAN_URL", "http://127.0.0.1:8131"), os.environ["COLLECTOR_NAME"], key,
                  os.environ.get("BUFFER_PATH", "collector-buffer.sqlite"))
    asyncio.run(c.run())


if __name__ == "__main__":
    main()
