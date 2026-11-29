"""Minimal Sparkplug B payload codec (protobuf wire format, hand-written: no protoc, no generated code).

Only the fields we need: Payload{timestamp=1, metrics=2, seq=3} and
Metric{name=1, alias=2, timestamp=3, datatype=4, is_null=7, int=10, long=11, float=12, double=13, bool=14, string=15}.
Unknown fields are skipped on decode, so payloads from real gateways (with properties, metadata, templates) parse.
"""
from __future__ import annotations

import struct

# Sparkplug B data types
INT8, INT16, INT32, INT64, UINT8, UINT16, UINT32, UINT64, FLOAT, DOUBLE, BOOLEAN, STRING, DATETIME, TEXT = range(1, 15)
_INTS32 = {INT8, INT16, INT32, UINT8, UINT16, UINT32}
_INTS64 = {INT64, UINT64, DATETIME}


def _varint(n: int) -> bytes:
    n &= (1 << 64) - 1
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def _key(field: int, wire: int) -> bytes:
    return _varint((field << 3) | wire)


def _ld(field: int, data: bytes) -> bytes:
    return _key(field, 2) + _varint(len(data)) + data


def encode_metric(name: str | None, value, datatype: int, timestamp: int | None = None, alias: int | None = None) -> bytes:
    b = bytearray()
    if name is not None:
        b += _ld(1, name.encode())
    if alias is not None:
        b += _key(2, 0) + _varint(alias)
    if timestamp is not None:
        b += _key(3, 0) + _varint(timestamp)
    b += _key(4, 0) + _varint(datatype)
    if value is None:
        b += _key(7, 0) + _varint(1)
    elif datatype in _INTS32:
        b += _key(10, 0) + _varint(int(value) & 0xFFFFFFFF)
    elif datatype in _INTS64:
        b += _key(11, 0) + _varint(int(value))
    elif datatype == FLOAT:
        b += _key(12, 5) + struct.pack("<f", float(value))
    elif datatype == DOUBLE:
        b += _key(13, 1) + struct.pack("<d", float(value))
    elif datatype == BOOLEAN:
        b += _key(14, 0) + _varint(1 if value else 0)
    elif datatype in (STRING, TEXT):
        b += _ld(15, str(value).encode())
    else:
        raise ValueError(f"unsupported datatype {datatype}")
    return bytes(b)


def encode_payload(metrics: list[bytes], timestamp: int, seq: int | None) -> bytes:
    b = bytearray(_key(1, 0) + _varint(timestamp))
    for m in metrics:
        b += _ld(2, m)
    if seq is not None:
        b += _key(3, 0) + _varint(seq)
    return bytes(b)


def _read_varint(buf: bytes, i: int) -> tuple[int, int]:
    shift = n = 0
    while True:
        if i >= len(buf):
            raise ValueError("truncated varint")
        c = buf[i]
        i += 1
        n |= (c & 0x7F) << shift
        if not c & 0x80:
            return n, i
        shift += 7
        if shift > 70:
            raise ValueError("varint too long")


def _fields(buf: bytes):
    i = 0
    while i < len(buf):
        k, i = _read_varint(buf, i)
        field, wire = k >> 3, k & 7
        if wire == 0:
            v, i = _read_varint(buf, i)
        elif wire == 1:
            v, i = buf[i:i + 8], i + 8
        elif wire == 5:
            v, i = buf[i:i + 4], i + 4
        elif wire == 2:
            ln, i = _read_varint(buf, i)
            v, i = buf[i:i + ln], i + ln
        else:
            raise ValueError(f"unsupported wire type {wire}")
        yield field, wire, v


def decode_metric(buf: bytes) -> dict:
    m: dict = {"name": None, "alias": None, "timestamp": None, "datatype": None, "value": None, "is_null": False}
    for field, wire, v in _fields(buf):
        if field == 1:
            m["name"] = v.decode()
        elif field == 2:
            m["alias"] = v
        elif field == 3:
            m["timestamp"] = v
        elif field == 4:
            m["datatype"] = v
        elif field == 7:
            m["is_null"] = bool(v)
        elif field == 10:
            m["value"] = v
        elif field == 11:
            m["value"] = v
        elif field == 12:
            m["value"] = struct.unpack("<f", v)[0]
        elif field == 13:
            m["value"] = struct.unpack("<d", v)[0]
        elif field == 14:
            m["value"] = bool(v)
        elif field == 15:
            m["value"] = v.decode()
    dt = m["datatype"]
    if isinstance(m["value"], int) and not isinstance(m["value"], bool):
        if dt in (INT8, INT16, INT32):            # signed 32-bit stored as uint32
            bits = {INT8: 8, INT16: 16, INT32: 32}[dt]
            v = m["value"] & ((1 << bits) - 1)
            m["value"] = v - (1 << bits) if v >> (bits - 1) else v
        elif dt == INT64 and m["value"] >> 63:
            m["value"] -= 1 << 64
    return m


def decode_payload(buf: bytes) -> dict:
    p: dict = {"timestamp": None, "seq": None, "metrics": []}
    for field, _wire, v in _fields(buf):
        if field == 1:
            p["timestamp"] = v
        elif field == 2:
            p["metrics"].append(decode_metric(v))
        elif field == 3:
            p["seq"] = v
    return p


def parse_topic(topic: str) -> dict | None:
    """spBv1.0/<group>/<type>/<edge>[/<device>] -> dict, or None if not a Sparkplug B topic."""
    parts = topic.split("/")
    if len(parts) < 4 or parts[0] != "spBv1.0":
        return None
    return {"group": parts[1], "type": parts[2], "edge": parts[3], "device": parts[4] if len(parts) > 4 else None}
