"""Live simulated plant as REAL protocol servers (127.0.0.1 only).

  python -m sim.serve [--demo] [--faults faults.json]

  PRESS-01 -> OPC UA server     opc.tcp://127.0.0.1:4840/medhanta/press   (browsable, units as properties)
  AHU-03   -> Modbus TCP "PLC"  127.0.0.1:15020 unit 1, holding registers only (map: sim/ahu_register_map.csv)
  PUMP-07  -> MQTT broker 127.0.0.1:1883 + Sparkplug B edge node  spBv1.0/Utilities/NBIRTH/EDGE-UT1, DBIRTH/.../PUMP-07

A faults file is a JSON list: [{"machine":"PUMP-07","kind":"bearing_wear","start_in_min":5,"ramp_min":240,
"duration_min":300,"severity":1}]. It is re-read every 10 s, so faults can be injected while it runs.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import struct
import time

from edge import sparkplug as spb

from .plant import CleanRoomAHU, Fault, TabletPress, UtilityPump

HOST = "127.0.0.1"
log = logging.getLogger("sim")


def demo_faults(now: float) -> list[Fault]:
    """Compressed-time faults so the live demo shows warnings within hours, not weeks."""
    # A 12-hour cycle repeated for 30 days, so a demo always has something going on: short excursions every few
    # hours (particles, humidity, feeder) and wear that builds up for hours and is then "repaired".
    m, h = 60.0, 3600.0
    out: list[Fault] = []
    for k in range(60):
        b = now + k * 12 * h
        out += [
            Fault("AHU-03", "particle_burst", b + 40 * m, 0, b + 52 * m, 0.9),
            Fault("PRESS-01", "feeder_starvation", b + 3 * h, 300, b + 3 * h + 25 * m, 0.8),
            Fault("AHU-03", "humidifier_fail", b + 6 * h, h, b + 9 * h, 1.0),
            Fault("PUMP-07", "bearing_wear", b + 1 * h, 9 * h, b + 11 * h, 1.0, failure_at=b + 10 * h),
            Fault("PRESS-01", "punch_wear", b, 10 * h, b + 11.5 * h, 1.0, failure_at=b + 10 * h),
        ]
        if k % 2 == 0:
            out.append(Fault("AHU-03", "filter_clog", b + 2 * h, 18 * h, b + 22 * h, 1.0, failure_at=b + 16 * h))
    return out


class FaultFile:
    def __init__(self, path: str | None, machines):
        self.path, self.machines, self.mtime, self.base = path, machines, 0.0, {m.name: list(m.faults) for m in machines}

    def poll(self):
        if not self.path or not os.path.exists(self.path):
            return
        mt = os.path.getmtime(self.path)
        if mt == self.mtime:
            return
        self.mtime = mt
        now = time.time()
        try:
            rows = json.load(open(self.path))
        except Exception as e:
            log.warning("faults file unreadable: %s", e)
            return
        for m in self.machines:
            m.faults = list(self.base[m.name])
        for r in rows:
            s = now + 60 * float(r.get("start_in_min", 0))
            dur = r.get("duration_min")
            f = Fault(r["machine"], r["kind"], s, 60 * float(r.get("ramp_min", 0)), s + 60 * float(dur) if dur else None,
                      float(r.get("severity", 1)))
            for m in self.machines:
                if m.name == f.machine:
                    m.faults.append(f)
        log.info("faults file loaded: %d faults", len(rows))


# ------------------------------------------------------------------------------------------------- OPC UA
async def opcua_server(press: TabletPress, state: dict, port: int = 4840):
    from asyncua import Server, ua

    server = Server()
    await server.init()
    server.set_endpoint(f"opc.tcp://{HOST}:{port}/medhanta/press")
    server.set_server_name("Medhanta simulated tablet press")
    server.set_security_policy([ua.SecurityPolicyType.NoSecurity])
    idx = await server.register_namespace("urn:medhanta:sim:press")
    plant = await server.nodes.objects.add_folder(idx, "Plant")
    area = await plant.add_folder(idx, "Compression")
    obj = await area.add_object(idx, press.name)
    nodes = {}
    first = press.step(time.time(), 1.0)
    for name, (unit, lo, hi) in TabletPress.TAGS.items():
        v = first[name]
        vt = (ua.VariantType.String if isinstance(v, str) else ua.VariantType.Boolean if isinstance(v, bool)
              else ua.VariantType.Int64 if name.endswith("Count") or name == "State" else ua.VariantType.Double)
        node = await obj.add_variable(ua.NodeId(f"{press.name}.{name}", idx), name, ua.Variant(v, vt))
        if unit:
            await node.add_property(idx, "EngineeringUnits", unit)
        if lo is not None:
            await node.add_property(idx, "EURange", f"{lo}..{hi}")
        nodes[name] = (node, vt)            # variables stay read-only for clients (default access level)
    state["opcua_nodes"] = nodes
    async with server:
        log.info("OPC UA up on opc.tcp://%s:%d/medhanta/press", HOST, port)
        while True:
            await asyncio.sleep(3600)


async def opcua_write(state: dict, values: dict, ts: float):
    from asyncua import ua
    nodes = state.get("opcua_nodes")
    if not nodes:
        return
    stamp = time.gmtime(ts)
    import datetime as dt
    src = dt.datetime.fromtimestamp(ts, dt.timezone.utc)
    for name, (node, vt) in nodes.items():
        dv = ua.DataValue(ua.Variant(values[name], vt), ua.StatusCode(ua.StatusCodes.Good), SourceTimestamp=src,
                          ServerTimestamp=src)
        await node.write_value(dv)
    del stamp


# ------------------------------------------------------------------------------------------------- Modbus
class ModbusPLC:
    """A tiny Modbus TCP server that answers FC3/FC4 from a register image and refuses writes (like a locked PLC)."""

    def __init__(self, size: int = 64):
        self.regs = [0] * size

    def load(self, v: dict, heartbeat: int):
        def i16(x):
            return int(round(x)) & 0xFFFF

        def u32(at, x):
            x = max(0, int(round(x))) & 0xFFFFFFFF
            self.regs[at], self.regs[at + 1] = x >> 16, x & 0xFFFF
        self.regs[0] = i16(v["RoomDP"] * 10)
        self.regs[1] = i16(v["SupplyTemp"] * 10)
        self.regs[2] = i16(v["RoomTemp"] * 10)
        self.regs[3] = i16(v["RoomRH"] * 10)
        u32(4, v["Particles05"])
        u32(6, v["Particles5"])
        self.regs[8] = i16(v["FilterDP"])
        self.regs[9] = i16(v["FanSpeed"] * 10)
        self.regs[10] = 1 if v["FanRunning"] else 0
        self.regs[11] = i16(v["Airflow"])
        self.regs[12] = heartbeat & 0xFFFF

    async def handle(self, r: asyncio.StreamReader, w: asyncio.StreamWriter):
        try:
            while True:
                head = await r.readexactly(7)
                tid, proto, length, unit = struct.unpack(">HHHB", head)
                pdu = await r.readexactly(length - 1)
                fn = pdu[0]
                if fn in (3, 4) and len(pdu) >= 5:
                    addr, cnt = struct.unpack(">HH", pdu[1:5])
                    if cnt < 1 or cnt > 125 or addr + cnt > len(self.regs):
                        resp = bytes([fn | 0x80, 2])
                    else:
                        data = struct.pack(f">{cnt}H", *self.regs[addr:addr + cnt])
                        resp = bytes([fn, len(data)]) + data
                else:
                    resp = bytes([fn | 0x80, 1])      # illegal function: writes are not accepted
                w.write(struct.pack(">HHHB", tid, proto, len(resp) + 1, unit) + resp)
                await w.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            w.close()


# ------------------------------------------------------------------------------------------------- MQTT / Sparkplug
async def mqtt_broker(port: int = 1883):
    from amqtt.broker import Broker
    cfg = {"listeners": {"default": {"type": "tcp", "bind": f"{HOST}:{port}"}},
           "plugins": {"amqtt.plugins.authentication.AnonymousAuthPlugin": {"allow_anonymous": True}}}
    broker = Broker(cfg)
    await broker.start()
    log.info("MQTT broker up on %s:%d", HOST, port)
    return broker


class SparkplugNode:
    GROUP, EDGE = "Utilities", "EDGE-UT1"

    def __init__(self, device: str, port: int = 1883):
        import paho.mqtt.client as mqtt
        self.device = device
        self.bdseq = 0
        self.seq = 0
        self.c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"sim-{self.EDGE}")
        self.port = port
        self.born = False
        self.c.on_connect = lambda *a, **k: setattr(self, "born", False)

    def topic(self, kind: str, dev: bool) -> str:
        return f"spBv1.0/{self.GROUP}/{kind}/{self.EDGE}" + (f"/{self.device}" if dev else "")

    def _seq(self) -> int:
        s = self.seq
        self.seq = (self.seq + 1) % 256
        return s

    def start(self):
        now = int(time.time() * 1000)
        death = spb.encode_payload([spb.encode_metric("bdSeq", self.bdseq, spb.UINT64)], now, None)
        self.c.will_set(self.topic("NDEATH", False), death, qos=1)
        self.c.connect(HOST, self.port, keepalive=15)
        self.c.loop_start()

    @staticmethod
    def dtype(name, v):
        return spb.BOOLEAN if isinstance(v, bool) else spb.DOUBLE

    def publish(self, values: dict, ts: float):
        if not self.c.is_connected():
            return
        ms = int(ts * 1000)
        # The historian never sends a rebirth command (read-only), so this edge node re-announces itself every
        # 5 minutes; a host that joins late learns the metrics then (Sparkplug 3.0 nodes do this on host STATE).
        if self.born and ts - getattr(self, "born_at", 0) > 300:
            self.born = False
        if not self.born:
            self.born_at = ts
            self.seq = 0
            nb = [spb.encode_metric("bdSeq", self.bdseq, spb.UINT64), spb.encode_metric("Node Control/Rebirth", False, spb.BOOLEAN)]
            self.c.publish(self.topic("NBIRTH", False), spb.encode_payload(nb, ms, self._seq()), qos=0)
            db = [spb.encode_metric(k, v, self.dtype(k, v), ms, alias=i + 1) for i, (k, v) in enumerate(values.items())]
            self.c.publish(self.topic("DBIRTH", True), spb.encode_payload(db, ms, self._seq()), qos=0)
            self.aliases = {k: i + 1 for i, k in enumerate(values)}
            self.born = True
            return
        dd = [spb.encode_metric(None, v, self.dtype(k, v), ms, alias=self.aliases[k]) for k, v in values.items()]
        self.c.publish(self.topic("DDATA", True), spb.encode_payload(dd, ms, self._seq()), qos=0)


# ------------------------------------------------------------------------------------------------- main loop
async def main(args):
    now = time.time()
    faults = demo_faults(now) if args.demo else []
    # demo: the press runs most of the time (short changeovers), starting with a batch at once
    press = TabletPress("PRESS-01", 21, [f for f in faults if f.machine == "PRESS-01"], t0=now,
                        **({"changeover_min": (8.0, 12.0), "cleaning_min": 30.0, "start_running": True} if args.demo else {}))
    ahu = CleanRoomAHU("AHU-03", 22, [f for f in faults if f.machine == "AHU-03"])
    pump = UtilityPump("PUMP-07", 23, [f for f in faults if f.machine == "PUMP-07"])
    ff = FaultFile(args.faults, [press, ahu, pump])
    state: dict = {}
    tasks = [asyncio.create_task(opcua_server(press, state, args.opcua_port))]
    plc = ModbusPLC()
    mb = await asyncio.start_server(plc.handle, HOST, args.modbus_port)
    log.info("Modbus PLC up on %s:%d", HOST, args.modbus_port)
    broker = await mqtt_broker(args.mqtt_port)
    node = SparkplugNode(pump.name, args.mqtt_port)
    node.start()
    status_path = args.status
    hb = 0
    last_ff = 0.0
    try:
        while True:
            t = time.time()
            if t - last_ff > 10:
                ff.poll()
                last_ff = t
            pv = press.step(t, 1.0)
            av = ahu.step(t, 1.0)
            uv = pump.step(t, 1.0)
            hb += 1
            await opcua_write(state, pv, t)
            plc.load(av, hb)
            node.publish(uv, t)
            if status_path and hb % 5 == 0:
                tmp = status_path + ".tmp"
                json.dump({"t": t, "PRESS-01": pv, "AHU-03": av, "PUMP-07": uv,
                           "faults": [f.as_label() for m in (press, ahu, pump) for f in m.faults if f.level(t) > 0]},
                          open(tmp, "w"))
                os.replace(tmp, status_path)
            await asyncio.sleep(max(0.0, 1.0 - (time.time() - t)))
    finally:
        for x in tasks:
            x.cancel()
        mb.close()
        node.c.loop_stop()
        await broker.shutdown()


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--demo", action="store_true", help="schedule compressed-time faults for a live demo")
    ap.add_argument("--faults", default=None)
    ap.add_argument("--status", default=None, help="write current values + active faults here every 5 s")
    ap.add_argument("--opcua-port", type=int, default=4840)
    ap.add_argument("--modbus-port", type=int, default=15020)
    ap.add_argument("--mqtt-port", type=int, default=1883)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    logging.getLogger("asyncua").setLevel(logging.WARNING)
    logging.getLogger("amqtt").setLevel(logging.WARNING)
    logging.getLogger("transitions").setLevel(logging.WARNING)
    asyncio.run(main(ap.parse_args()))
