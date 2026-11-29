"""Collector parts: Sparkplug B codec, Modbus decoding and read-only rules, deadband, OPC UA quality mapping."""
import pytest

from edge import sparkplug as spb
from edge.collector import BAD, GOOD, UNCERTAIN, TagCfg, opc_quality
from edge.modbus import READ_FUNCTIONS, ModbusError, ModbusReader, RegisterEntry, blocks, load_register_map


def test_sparkplug_roundtrip():
    ms = [spb.encode_metric("VibRMS", 1.25, spb.DOUBLE, 1000, alias=1), spb.encode_metric("Running", True, spb.BOOLEAN),
          spb.encode_metric("Count", -5, spb.INT32), spb.encode_metric("Note", "ok", spb.STRING), spb.encode_metric("Gone", None, spb.DOUBLE)]
    p = spb.decode_payload(spb.encode_payload(ms, 123, 7))
    assert p["timestamp"] == 123 and p["seq"] == 7
    assert [m["value"] for m in p["metrics"]] == [1.25, True, -5, "ok", None]
    assert p["metrics"][0]["alias"] == 1 and p["metrics"][4]["is_null"]
    assert spb.parse_topic("spBv1.0/G/DDATA/E/D") == {"group": "G", "type": "DDATA", "edge": "E", "device": "D"}
    assert spb.parse_topic("other/topic") is None


def test_modbus_decode_and_blocks():
    e = [RegisterEntry(0, "a", "int16", 0.1), RegisterEntry(4, "b", "uint32"), RegisterEntry(200, "c", "float32")]
    regs = [0xFFF6, 0, 0, 0, 0x0001, 0x0002]
    assert e[0].decode(regs, 0) == pytest.approx(-1.0)
    assert e[1].decode(regs, 0) == 65538
    bl = blocks(e)
    assert [(b[1], b[2]) for b in bl] == [(0, 6), (200, 2)]


def test_modbus_is_read_only():
    assert set(READ_FUNCTIONS) == {3, 4}
    assert not any(n.startswith("write") for n in dir(ModbusReader))
    with pytest.raises(ValueError):
        load_register_map("address,name,type,function\n0,A,int16,16\n", is_text=True)


@pytest.mark.asyncio
async def test_modbus_refuses_write_function():
    r = ModbusReader("127.0.0.1", 1)
    with pytest.raises(ModbusError):
        await r.read(0, 1, function=6)


def test_deadband_and_quality():
    t = TagCfg(1, "x", 1000, 0.5, False, "number")
    assert t.keep(10.0, GOOD, 0)
    t.row(10.0, GOOD, 0, None)
    assert not t.keep(10.2, GOOD, 2000)          # inside the deadband
    assert t.keep(10.6, GOOD, 3000)              # beyond it
    assert t.keep(10.0, UNCERTAIN, 3000)         # quality change always stored
    assert t.keep(10.0, GOOD, 0 + 601_000)       # still stored after 10 minutes of silence
    assert (opc_quality(0), opc_quality(0x40000000), opc_quality(0x80000000)) == (GOOD, UNCERTAIN, BAD)


def test_demo_schedule_is_fixed_to_the_clock():
    """History and live simulators use the same schedule: the same fault is found from either side of a restart."""
    from sim.plant import DAY, demo_schedule
    t = 1796000000.0
    a = {(f.machine, f.kind, f.start) for f in demo_schedule(t - 45 * DAY, t)}
    b = {(f.machine, f.kind, f.start) for f in demo_schedule(t - DAY, t + 60 * DAY)}
    wear_now = [x for x in a if x in b and x[1] in ("bearing_wear", "punch_wear", "filter_clog")]
    assert wear_now, "a wear cycle running at the join must be in both"
    assert {"particle_burst", "humidifier_fail", "feeder_starvation"} <= {k for _, k, _ in a}
