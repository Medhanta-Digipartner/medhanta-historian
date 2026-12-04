"""Simulated plant: 3 machines with simple physics, noise and injectable faults.

The same classes drive the live protocol servers (1 s steps) and the fast history generator (10-60 s steps),
so the ML is trained on exactly the behaviour the collector will later see.

Machines (owner 29 Nov: only 3):
  TabletPress  - OPC UA     - force, speed, weight, ejection force, counts, batches, punch wear
  CleanRoomAHU - Modbus TCP - room dP, temps, RH, particles, filter dP, fan; filter clogging
  UtilityPump  - MQTT/SpB   - vibration, bearing temp, current, pressure, flow; bearing wear

Every fault has a start time, a kind and a severity ramp, and is written to the label list so the ML can be
scored against ground truth (precision, recall, lead time).
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np

DAY = 86400.0
HOUR = 3600.0

# The press's two products. Older demo installations ran PARA500 / MET850 (machine codes); new ones send the demo
# master-data product codes, so the batches show product names from master data. The bundled collector gets the
# list from the app (edge.json "products" -> HISTORIAN_SIM_PRODUCTS); recipes go by position (1st = paracetamol-like,
# 2nd = the heavier metformin-like tablet), so the physics is the same whatever the codes are.
LEGACY_PRODUCTS = ("PARA500", "MET850")


def sim_products(env: str | None = None) -> tuple[str, ...]:
    import os
    raw = os.environ.get("HISTORIAN_SIM_PRODUCTS", "") if env is None else env
    got = tuple(x.strip() for x in raw.split(",") if x.strip())
    return got if len(got) >= 2 else LEGACY_PRODUCTS


@dataclass
class Fault:
    machine: str
    kind: str
    start: float          # epoch seconds: first moment the fault physically exists
    ramp: float           # seconds from start to full severity (0 = step)
    end: float | None     # repaired at (None = until end of run)
    severity: float = 1.0
    failure_at: float | None = None   # for degradation faults: when the machine would fail / trip

    def level(self, t: float) -> float:
        if t < self.start or (self.end is not None and t >= self.end):
            return 0.0
        if self.ramp <= 0:
            return self.severity
        x = min(1.0, (t - self.start) / self.ramp)
        return self.severity * x

    def as_label(self) -> dict:
        return {"machine": self.machine, "kind": self.kind, "start": self.start, "end": self.end,
                "ramp": self.ramp, "severity": self.severity, "failure_at": self.failure_at}


@dataclass
class Machine:
    name: str
    seed: int = 1
    faults: list[Fault] = field(default_factory=list)

    def __post_init__(self):
        self.rng = np.random.default_rng(self.seed)

    def f(self, kind: str, t: float) -> float:
        return sum(x.level(t) for x in self.faults if x.kind == kind)

    def n(self, sd: float) -> float:
        return float(self.rng.normal(0.0, sd))


# --------------------------------------------------------------------------------------------- tablet press
class TabletPress(Machine):
    """Rotary tablet press. Batches of ~6 h with short changeovers, nightly cleaning stop.

    Physics (simplified Heckel-like): main compression force rises with fill weight and falls slightly with speed
    (less dwell time). Tablet weight follows fill depth and powder bulk density (slow drift per batch). Punch wear
    raises ejection force and force scatter. Feed-frame starvation lowers weight and force together.
    Faults: punch_wear (degradation, weeks), feeder_starvation (minutes-hours), sticking (hours), jam (stop).
    """
    TAGS = {
        "TurretSpeed": ("rpm", 0, 80), "Output": ("tab/h", 0, 300000),
        "MainForce": ("kN", 0, 40), "PreForce": ("kN", 0, 10), "EjectionForce": ("N", 0, 800),
        "TabletWeight": ("mg", 0, 800), "FillDepth": ("mm", 0, 20), "MotorCurrent": ("A", 0, 60),
        "Running": ("", 0, 1), "State": ("", 0, 3), "GoodCount": ("tab", 0, 1e12), "RejectCount": ("tab", 0, 1e12),
        "BatchId": ("", None, None), "Product": ("", None, None),
    }
    STATES = {0: "stopped", 1: "running", 2: "fault", 3: "changeover"}
    STATIONS = 36

    def __init__(self, name="PRESS-01", seed=1, faults=None, t0=0.0, products=None, changeover_min=(25.0, 45.0),
                 cleaning_min=90.0, start_running=False):
        super().__init__(name, seed, faults or [])
        products = tuple(products) if products else sim_products()
        self.products = products
        self.good = 0.0
        self.reject = 0.0
        self.batch_no = 0
        self.batch_id = ""
        self.product = products[0]
        self.batch_start = t0
        self.batch_len = 6 * HOUR
        self.changeover_min, self.cleaning_min = changeover_min, cleaning_min
        self.state = 3
        self.state_until = t0 if start_running else t0 + 20 * 60
        self.density = 1.0
        self.speed = 0.0
        self.batches: list[dict] = []   # batch context (start, end, id, product) = what TrueBatch would hold
        self.stops: list[dict] = []     # unplanned stops (start, end, reason) = what RISE would hold

    def _target(self):
        # product recipe: target weight mg, target speed rpm, fill depth mm
        return ((560.0, 55.0, 11.2), (920.0, 42.0, 15.8))[self._recipe()]

    def _recipe(self) -> int:
        return (self.products.index(self.product) % 2) if self.product in self.products else 0

    def _start_batch(self, t):
        self.batch_no += 1
        self.product = self.products[(self.batch_no // 3) % len(self.products)]
        # batch number from the start time (yymmdd-hhmm): unique, and it continues after a restart of the simulator
        import datetime as _dt
        self.batch_id = "B" + _dt.datetime.fromtimestamp(t, _dt.timezone.utc).strftime("%y%m%d-%H%M")
        self.batch_start = t
        self.batch_len = (5.5 + self.rng.uniform(0, 1.0)) * HOUR
        self.density = 1.0 + self.n(0.012)       # powder lot to lot variation
        self.batches.append({"batch_id": self.batch_id, "product": self.product, "start": t, "end": None})

    def step(self, t: float, dt: float) -> dict:
        tw, ts, fd = self._target()
        jam = self.f("jam", t) > 0
        hour = (t % DAY) / HOUR
        # state machine
        if self.state in (0, 3) and t >= self.state_until:
            if self.state == 3 or not self.batch_id:
                self._start_batch(t)
            self.state = 1
        if self.state == 1:
            if jam:
                self.state = 2
                self.stops.append({"start": t, "end": None, "reason": "jam"})
            elif t - self.batch_start >= self.batch_len:
                self.batches[-1]["end"] = t
                self.batch_id = ""
                cleaning = 2 <= hour < 4 and self.rng.random() < 0.6
                self.state = 0 if cleaning else 3
                lo, hi = self.changeover_min
                self.state_until = t + (self.cleaning_min * 60 if cleaning else (lo + self.rng.uniform(0, hi - lo)) * 60)
            elif self.rng.random() < dt / (30 * HOUR):  # random short stop (minor, ~1/30h)
                self.state = 2
                self.stops.append({"start": t, "end": None, "reason": "minor stop"})
        elif self.state == 2 and not jam:
            if self.stops and self.stops[-1]["end"] is None and self.stops[-1]["reason"] == "minor stop":
                if self.rng.random() < dt / 300:
                    self.stops[-1]["end"] = t
                    self.state = 1
            else:
                if self.stops and self.stops[-1]["end"] is None:
                    self.stops[-1]["end"] = t
                self.state = 1

        wear = self.f("punch_wear", t)          # 0..1
        starve = self.f("feeder_starvation", t)  # 0..1
        stick = self.f("sticking", t)            # 0..1
        running = self.state == 1
        target_speed = ts if running else 0.0
        self.speed += (target_speed - self.speed) * min(1.0, dt / 20.0)
        sp = max(self.speed, 0.0)

        fill = fd * (1 + self.n(0.002))
        weight = tw * self.density * (1 - 0.18 * starve) * (1 + self.n(0.006 + 0.01 * wear))
        weight *= 1 + 0.004 * math.sin(2 * math.pi * (t - self.batch_start) / (45 * 60))  # hopper level cycle
        dwell = 1.0 - 0.12 * (sp / 80.0)
        main = (14.0 if self._recipe() == 0 else 22.0) * (weight / tw) ** 3.2 * (0.6 + 0.4 * dwell) / 0.9
        main *= 1 + self.n(0.015 + 0.06 * wear + 0.03 * starve)
        pre = 0.18 * main * (1 + self.n(0.03))
        eject = 220.0 * (1 + 0.9 * wear ** 1.5 + 1.2 * stick) * (main / 15.0) ** 0.5 * (1 + self.n(0.04))
        current = 6.0 + 0.32 * sp + 0.25 * main + 4.0 * wear * (sp / ts if ts else 0) + self.n(0.3)
        if not running:
            main = pre = eject = 0.0
            weight = 0.0
            current = 2.0 + self.n(0.1) if self.state != 0 else 0.4 + self.n(0.05)
        out = sp * self.STATIONS * 60.0
        if running:
            made = out * dt / 3600.0
            reject_rate = 0.002 + 0.04 * starve + 0.01 * wear + 0.02 * stick
            self.reject += made * reject_rate
            self.good += made * (1 - reject_rate)
        return {
            "TurretSpeed": round(sp, 2), "Output": round(out, 0), "MainForce": round(max(main, 0), 3),
            "PreForce": round(max(pre, 0), 3), "EjectionForce": round(max(eject, 0), 1),
            "TabletWeight": round(max(weight, 0), 2), "FillDepth": round(fill if running else 0.0, 3),
            "MotorCurrent": round(max(current, 0), 2), "Running": running, "State": self.state,
            "GoodCount": int(self.good), "RejectCount": int(self.reject),
            "BatchId": self.batch_id, "Product": self.product,
        }


# --------------------------------------------------------------------------------------------- clean room AHU
class CleanRoomAHU(Machine):
    """Air handling unit serving a Grade C compression suite.

    Fan speed is PID-controlled to hold supply airflow. As the HEPA/bag filter clogs, filter dP rises, the fan
    speeds up to compensate; once at 100 % the airflow falls, room dP falls and particles rise. Outside weather
    drives RH and temperature load (daily cycle). Door openings give short room dP dips.
    Faults: filter_clog (degradation, weeks), humidifier_fail (RH drifts up/down, hours), fan_belt_slip (hours),
    particle_burst (minutes, activity in room).
    """
    TAGS = {
        "RoomDP": ("Pa", 10, 30), "SupplyTemp": ("degC", 14, 22), "RoomTemp": ("degC", 18, 25),
        "RoomRH": ("%RH", 30, 60), "Particles05": ("/m3", 0, 352000), "Particles5": ("/m3", 0, 2900),
        "FilterDP": ("Pa", 0, 450), "FanSpeed": ("%", 0, 100), "FanRunning": ("", 0, 1),
        "Airflow": ("m3/h", 0, 12000),
    }

    def __init__(self, name="AHU-03", seed=2, faults=None):
        super().__init__(name, seed, faults or [])
        self.fan = 62.0
        self.rh = 45.0
        self.room_t = 21.0
        self.base_clog = 0.0

    def step(self, t: float, dt: float) -> dict:
        hour = (t % DAY) / HOUR
        doy = (t % (365 * DAY)) / DAY
        out_t = 26 + 6 * math.sin(2 * math.pi * (hour - 9) / 24) + 5 * math.sin(2 * math.pi * (doy - 100) / 365)
        out_rh = 60 + 20 * math.sin(2 * math.pi * (doy - 160) / 365) - 10 * math.sin(2 * math.pi * (hour - 9) / 24)
        clog = self.f("filter_clog", t)
        hum = self.f("humidifier_fail", t)
        belt = self.f("fan_belt_slip", t)
        burst = self.f("particle_burst", t)
        # normal slow clogging between filter changes (every ~120 days) adds a gentle baseline
        self.base_clog = (t % (120 * DAY)) / (120 * DAY) * 0.25
        k = 1.0 + 2.2 * (clog + self.base_clog)                 # filter resistance factor
        target_flow = 9000.0
        # flow ~ fan speed / sqrt(resistance); fan controller raises speed to hold flow
        eff = 1.0 - 0.35 * belt
        needed = target_flow / 9000.0 * 62.0 * math.sqrt(k) / eff
        self.fan += (min(needed, 100.0) - self.fan) * min(1.0, dt / 60.0)
        self.fan = float(np.clip(self.fan + self.n(0.2), 0, 100))
        flow = 9000.0 * (self.fan / 62.0) * eff / math.sqrt(k) * (1 + self.n(0.01))
        fdp = 140.0 * k * (flow / 9000.0) ** 2 * (1 + self.n(0.01))
        door = 1.0 if self.rng.random() < dt / 1800 else 0.0     # door opening ~ every 30 min, short dip
        room_dp = 18.0 * (flow / 9000.0) ** 2 - 7.0 * door + self.n(0.35)
        supply_t = 16.5 + 0.04 * (out_t - 26) + self.n(0.08)
        self.room_t += ((supply_t + 4.2 + 0.03 * (out_t - 26) * (9000 / max(flow, 1000))) - self.room_t) * min(1.0, dt / 900)
        rh_target = 45.0 + 0.12 * (out_rh - 60) + 18.0 * hum
        self.rh += (rh_target - self.rh) * min(1.0, dt / 1200)
        activity = 1.0 if 6 <= hour < 22 else 0.3
        lam05 = (2500 * activity + 60000 * burst) * (9000 / max(flow, 1500)) ** 2
        p05 = float(self.rng.poisson(max(lam05, 1)))
        p5 = float(self.rng.poisson(max(lam05 / 120.0, 0.1)))
        return {
            "RoomDP": round(room_dp, 2), "SupplyTemp": round(supply_t, 2), "RoomTemp": round(self.room_t + self.n(0.05), 2),
            "RoomRH": round(self.rh + self.n(0.3), 2), "Particles05": p05, "Particles5": p5,
            "FilterDP": round(fdp, 1), "FanSpeed": round(self.fan, 2), "FanRunning": True,
            "Airflow": round(flow, 0),
        }


# --------------------------------------------------------------------------------------------- utility pump
class UtilityPump(Machine):
    """Centrifugal pump on the purified-water / chilled-water loop (duty pump, runs 24/7 with short swaps).

    Bearing wear follows the classic P-F curve: vibration RMS flat, then exponential growth over 2-4 weeks; bearing
    temperature follows with a lag; at failure vibration exceeds ~7.1 mm/s (ISO 10816 zone D for this class).
    Cavitation: suction pressure low -> noisy discharge pressure and broadband vibration. Impeller wear: flow and
    head fall slowly, current falls slightly.
    """
    TAGS = {
        "VibRMS": ("mm/s", 0, 7.1), "VibPeak": ("mm/s", 0, 20), "BearingTemp": ("degC", 0, 85),
        "MotorCurrent": ("A", 0, 40), "DischargePressure": ("bar", 0, 6), "SuctionPressure": ("bar", 0, 3),
        "Flow": ("m3/h", 0, 60), "Speed": ("rpm", 0, 3000), "Running": ("", 0, 1),
    }

    def __init__(self, name="PUMP-07", seed=3, faults=None):
        super().__init__(name, seed, faults or [])
        self.btemp = 45.0
        self.running = True

    def step(self, t: float, dt: float) -> dict:
        hour = (t % DAY) / HOUR
        bear = self.f("bearing_wear", t)   # 0..1, shaped exponentially below
        cav = self.f("cavitation", t)
        imp = self.f("impeller_wear", t)
        # weekly 20-minute pump swap (Sunday 03:00) -> off
        week_pos = (t % (7 * DAY)) / HOUR
        self.running = not (75.0 <= week_pos < 75.33)
        if not self.running:
            self.btemp += (30.0 - self.btemp) * min(1.0, dt / 1800)
            return {"VibRMS": round(0.05 + abs(self.n(0.02)), 3), "VibPeak": round(0.2 + abs(self.n(0.05)), 3),
                    "BearingTemp": round(self.btemp, 2), "MotorCurrent": 0.0, "DischargePressure": round(1.2 + self.n(0.02), 3),
                    "SuctionPressure": round(1.2 + self.n(0.02), 3), "Flow": 0.0, "Speed": 0.0, "Running": False}
        demand = 1.0 + 0.08 * math.sin(2 * math.pi * (hour - 10) / 24)   # plant water demand cycle
        flow = 42.0 * demand * (1 - 0.15 * imp) * (1 + self.n(0.01))
        suction = 1.3 - 0.9 * cav + self.n(0.02)
        head = 4.6 * (1 - 0.12 * imp) - 0.0006 * (flow - 42) ** 2
        discharge = suction + head * (1 + self.n(0.006 + 0.05 * cav))
        bear_v = 0.15 * (math.exp(3.6 * bear) - 1)                     # P-F curve: ~0 -> ~5.4 mm/s
        vib = (1.6 + bear_v + 1.8 * cav) * (1 + self.n(0.05))
        peak = vib * (2.2 + 1.4 * bear + 0.8 * cav) * (1 + abs(self.n(0.08)))
        tgt = 44.0 + 0.15 * (flow - 42) + 22.0 * bear ** 2 + 4 * math.sin(2 * math.pi * (hour - 14) / 24)
        self.btemp += (tgt - self.btemp) * min(1.0, dt / 1200)
        current = 24.0 * (flow / 42.0) ** 0.8 * (1 - 0.05 * imp) * (1 + 0.04 * bear) * (1 + self.n(0.01))
        return {
            "VibRMS": round(max(vib, 0), 3), "VibPeak": round(max(peak, 0), 3), "BearingTemp": round(self.btemp + self.n(0.15), 2),
            "MotorCurrent": round(current, 2), "DischargePressure": round(discharge, 3), "SuctionPressure": round(suction, 3),
            "Flow": round(flow, 2), "Speed": round(2950 + self.n(3), 1), "Running": True,
        }


def default_faults(t0: float, days: int, seed: int = 7) -> list[Fault]:
    """A fault schedule for a history run: a mix of slow degradation and short events, spread over the period."""
    rng = np.random.default_rng(seed)
    out: list[Fault] = []
    span = days * DAY

    def at(frac):
        return t0 + frac * span

    # press: punch wear twice (fixed by tooling change), a few starvation episodes, sticking, jams
    for frac in (0.18, 0.62):
        s = at(frac)
        ramp = rng.uniform(14, 21) * DAY
        out.append(Fault("PRESS-01", "punch_wear", s, ramp, s + ramp + 2 * DAY, 1.0, failure_at=s + ramp))
    for frac in rng.uniform(0.05, 0.95, 6):
        s = at(frac)
        out.append(Fault("PRESS-01", "feeder_starvation", s, 600, s + rng.uniform(1, 3) * HOUR, rng.uniform(0.5, 1.0)))
    for frac in rng.uniform(0.05, 0.95, 3):
        s = at(frac)
        out.append(Fault("PRESS-01", "sticking", s, 2 * HOUR, s + 6 * HOUR, 1.0))
    for frac in rng.uniform(0.02, 0.98, 8):
        s = at(frac)
        out.append(Fault("PRESS-01", "jam", s, 0, s + rng.uniform(20, 90) * 60, 1.0))
    # AHU: one fast clog (bag filter damage), humidifier failures, belt slip, particle bursts
    s = at(0.40)
    out.append(Fault("AHU-03", "filter_clog", s, 18 * DAY, s + 20 * DAY, 1.0, failure_at=s + 14 * DAY))
    for frac in rng.uniform(0.05, 0.95, 3):
        s = at(frac)
        out.append(Fault("AHU-03", "humidifier_fail", s, 3 * HOUR, s + 10 * HOUR, rng.choice([-1.0, 1.0])))
    s = at(0.78)
    out.append(Fault("AHU-03", "fan_belt_slip", s, 2 * DAY, s + 3 * DAY, 1.0))
    for frac in rng.uniform(0.02, 0.98, 10):
        s = at(frac)
        out.append(Fault("AHU-03", "particle_burst", s, 0, s + rng.uniform(5, 25) * 60, rng.uniform(0.4, 1.0)))
    # pump: two bearing failures, cavitation episodes, slow impeller wear
    for frac in (0.30, 0.82):
        s = at(frac)
        ramp = rng.uniform(18, 28) * DAY
        out.append(Fault("PUMP-07", "bearing_wear", s, ramp, s + ramp + DAY, 1.0, failure_at=s + ramp))
    for frac in rng.uniform(0.05, 0.95, 4):
        s = at(frac)
        out.append(Fault("PUMP-07", "cavitation", s, 900, s + rng.uniform(1, 4) * HOUR, rng.uniform(0.4, 0.9)))
    out.append(Fault("PUMP-07", "impeller_wear", t0, span, None, 0.6))
    return sorted(out, key=lambda f: f.start)


def build_plant(faults: list[Fault] | None = None, t0: float = 0.0, seed: int = 11):
    faults = faults or []
    by = lambda m: [f for f in faults if f.machine == m]
    return [TabletPress("PRESS-01", seed, by("PRESS-01"), t0=t0),
            CleanRoomAHU("AHU-03", seed + 1, by("AHU-03")),
            UtilityPump("PUMP-07", seed + 2, by("PUMP-07"))]


# --------------------------------------------------------------------------------------------- demo schedule
# The demo plant follows one schedule fixed to the clock, used for the simulated history AND the live simulators, so
# the two join up (a bearing that is wearing in the history keeps wearing live) and an update of the demo that restarts
# the simulators picks up the same phase. Wear builds up over days and is then "repaired"; short events (particles,
# humidity, feeder) come every day or two. CYCLE_ZERO is chosen so that on the first demo days the pump bearing is
# in a visible wear stage, and the machines are at different stages (pump late, press mid, AHU filter early).
CYCLE_ZERO = 1795651200.0          # 26 Nov 2026 00:00 UTC (the pump's first wear cycle started then minus 6 days)
WEAR = [  # machine, kind, cycle days, start offset days (from CYCLE_ZERO), ramp days, severity
    ("PUMP-07", "bearing_wear", 14.0, -6.0, 12.0, 1.0),
    ("PRESS-01", "punch_wear", 16.0, -14.8, 14.0, 1.0),
    ("AHU-03", "filter_clog", 24.0, -21.3, 20.0, 1.0),
]
EVENTS = [  # machine, kind, every days, offset hours, duration min, ramp min, severity
    ("AHU-03", "particle_burst", 1.0, 10.0, 12, 0, 0.9),
    ("AHU-03", "humidifier_fail", 3.0, 30.0, 180, 60, 1.0),
    ("PRESS-01", "feeder_starvation", 2.0, 15.0, 25, 5, 0.8),
    ("PUMP-07", "cavitation", 4.0, 50.0, 90, 15, 0.7),
]


def demo_schedule(t0: float, t1: float) -> list[Fault]:
    """All demo faults that touch [t0, t1], from the clock-fixed schedule above."""
    out: list[Fault] = []
    for machine, kind, cycle, off, ramp, sev in WEAR:
        c, s0 = cycle * DAY, CYCLE_ZERO + off * DAY
        k = math.floor((t0 - s0) / c) - 1
        while s0 + k * c < t1:
            st = s0 + k * c
            if st + c > t0:
                out.append(Fault(machine, kind, st, ramp * DAY, st + (ramp + 0.5) * DAY, sev, failure_at=st + ramp * DAY))
            k += 1
    for machine, kind, every, off_h, dur, ramp, sev in EVENTS:
        e, s0 = every * DAY, CYCLE_ZERO + off_h * HOUR
        k = math.floor((t0 - s0) / e)
        while s0 + k * e < t1:
            st = s0 + k * e
            if st + dur * 60 > t0:
                out.append(Fault(machine, kind, st, ramp * 60, st + dur * 60, sev))
            k += 1
    return sorted(out, key=lambda f: f.start)
