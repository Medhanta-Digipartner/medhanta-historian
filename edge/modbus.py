"""Minimal Modbus TCP: a READ-ONLY client and the register-map decoder.

The client implements only function codes 3 (read holding registers) and 4 (read input registers).
There is deliberately no write function anywhere in the product: the historian never writes to a PLC.
"""
from __future__ import annotations

import asyncio
import csv
import struct
from dataclasses import dataclass

READ_HOLDING = 3
READ_INPUT = 4
READ_FUNCTIONS = (READ_HOLDING, READ_INPUT)


class ModbusError(Exception):
    pass


class ModbusReader:
    def __init__(self, host: str, port: int, unit: int = 1, timeout: float = 3.0):
        self.host, self.port, self.unit, self.timeout = host, port, unit, timeout
        self._r: asyncio.StreamReader | None = None
        self._w: asyncio.StreamWriter | None = None
        self._tid = 0
        self._lock = asyncio.Lock()

    async def connect(self):
        self._r, self._w = await asyncio.wait_for(asyncio.open_connection(self.host, self.port), self.timeout)

    async def close(self):
        if self._w:
            self._w.close()
            try:
                await self._w.wait_closed()
            except Exception:
                pass
        self._r = self._w = None

    @property
    def connected(self) -> bool:
        return self._w is not None and not self._w.is_closing()

    async def read(self, address: int, count: int, function: int = READ_HOLDING) -> list[int]:
        if function not in READ_FUNCTIONS:
            raise ModbusError("only read functions are allowed")
        if not 1 <= count <= 125:
            raise ModbusError("count must be 1..125")
        async with self._lock:
            if not self.connected:
                await self.connect()
            self._tid = (self._tid + 1) & 0xFFFF
            pdu = struct.pack(">BHH", function, address, count)
            self._w.write(struct.pack(">HHHB", self._tid, 0, len(pdu) + 1, self.unit) + pdu)
            await self._w.drain()
            try:
                head = await asyncio.wait_for(self._r.readexactly(7), self.timeout)
                tid, _proto, length, _unit = struct.unpack(">HHHB", head)
                body = await asyncio.wait_for(self._r.readexactly(length - 1), self.timeout)
            except (asyncio.IncompleteReadError, asyncio.TimeoutError, ConnectionError) as e:
                await self.close()
                raise ModbusError(f"no answer: {e.__class__.__name__}") from e
            if tid != self._tid:
                await self.close()
                raise ModbusError("transaction id mismatch")
            if body[0] & 0x80:
                raise ModbusError(f"exception code {body[1]}")
            n = body[1]
            return list(struct.unpack(f">{n // 2}H", body[2:2 + n]))


@dataclass
class RegisterEntry:
    """One row of a register map (what the old PLC's documentation gives us)."""
    address: int
    name: str
    type: str          # int16 | uint16 | int32 | uint32 | float32 | bool
    scale: float = 1.0
    unit: str = ""
    function: int = READ_HOLDING
    description: str = ""

    @property
    def width(self) -> int:
        return 2 if self.type in ("int32", "uint32", "float32") else 1

    def decode(self, regs: list[int], base: int):
        i = self.address - base
        w = regs[i:i + self.width]
        if self.type == "uint16":
            v = w[0]
        elif self.type == "int16":
            v = struct.unpack(">h", struct.pack(">H", w[0]))[0]
        elif self.type == "bool":
            return bool(w[0])
        elif self.type == "uint32":
            v = (w[0] << 16) | w[1]
        elif self.type == "int32":
            v = struct.unpack(">i", struct.pack(">HH", w[0], w[1]))[0]
        elif self.type == "float32":
            v = struct.unpack(">f", struct.pack(">HH", w[0], w[1]))[0]
        else:
            raise ModbusError(f"unknown type {self.type}")
        return v * self.scale


TYPES = ("int16", "uint16", "int32", "uint32", "float32", "bool")


def load_register_map(path_or_text: str, is_text: bool = False) -> list[RegisterEntry]:
    """CSV columns: address,name,type,scale,unit,function,description. Validated row by row."""
    import io
    fh = io.StringIO(path_or_text) if is_text else open(path_or_text, newline="")
    out = []
    with fh:
        for n, row in enumerate(csv.DictReader(fh), start=2):
            t = (row.get("type") or "").strip()
            if t not in TYPES:
                raise ValueError(f"row {n}: type must be one of {', '.join(TYPES)}")
            fn = int(row.get("function") or READ_HOLDING)
            if fn not in READ_FUNCTIONS:
                raise ValueError(f"row {n}: function must be 3 or 4 (read only)")
            out.append(RegisterEntry(int(row["address"]), row["name"].strip(), t, float(row.get("scale") or 1),
                                     (row.get("unit") or "").strip(), fn, (row.get("description") or "").strip()))
    names = [e.name for e in out]
    if len(set(names)) != len(names):
        raise ValueError("duplicate names in register map")
    return out


def blocks(entries: list[RegisterEntry], max_gap: int = 8) -> list[tuple[int, int, int, list[RegisterEntry]]]:
    """Group entries into as few read requests as possible: (function, start, count, entries)."""
    out = []
    for fn in READ_FUNCTIONS:
        es = sorted((e for e in entries if e.function == fn), key=lambda e: e.address)
        cur: list[RegisterEntry] = []
        for e in es:
            if cur and (e.address - (cur[-1].address + cur[-1].width) > max_gap
                        or e.address + e.width - cur[0].address > 125):
                out.append((fn, cur[0].address, cur[-1].address + cur[-1].width - cur[0].address, cur))
                cur = []
            cur.append(e)
        if cur:
            out.append((fn, cur[0].address, cur[-1].address + cur[-1].width - cur[0].address, cur))
    return out
