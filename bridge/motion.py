from __future__ import annotations

import math
from dataclasses import dataclass

HOMED_TTL_SECONDS = 540.0
XY_FEEDRATE = 3000
Z_FEEDRATE = 300


class MotionError(ValueError):
    pass


@dataclass(frozen=True)
class Limits:
    max_x: float = 220.0
    max_y: float = 220.0
    max_z: float = 240.0
    min_z: float = 5.0
    max_step: float = 50.0
    probe_margin: float = 30.0
    travel_z: float = 10.0


@dataclass(frozen=True)
class Step:
    command: str
    timeout: float = 10.0
    check: str | None = None


def _number(value: object, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise MotionError(f"{name} must be a finite number")
    return float(value)


def _require_clear(params: dict) -> None:
    if params.get("bedClear") is not True:
        raise MotionError("The bed must be confirmed clear")


def _guards() -> list[Step]:
    return [Step("M27", check="not_printing"), Step("M105", check="hotend_off")]


def _lift(limits: Limits) -> list[Step]:
    return [
        Step("G90"),
        Step(f"G1 Z{limits.travel_z:.2f} F{Z_FEEDRATE}", 60.0),
        Step("M400", 60.0),
        Step("M114"),
    ]


def build_steps(
    action: str,
    params: dict,
    limits: Limits,
    homed: bool,
    position: dict,
    probe_detected: bool,
) -> list[Step]:
    if action == "home":
        _require_clear(params)
        sensor = [Step("M119", check="z_open")]
        if probe_detected:
            sensor = [
                Step("M280 P0 S160"),
                Step("M280 P0 S10"),
                Step("G4 P700"),
                *sensor,
                Step("M280 P0 S90"),
                Step("G4 P700"),
            ]
        return _guards() + sensor + [
            Step("G28 R10", 180.0, "homed"),
            Step("M84 S600"),
        ] + _lift(limits)

    if not homed:
        raise MotionError("Printer is not homed; run home first")

    if action == "move":
        target: dict[str, float] = {}
        for axis, low, high in (
            ("x", 0.0, limits.max_x),
            ("y", 0.0, limits.max_y),
            ("z", limits.min_z, limits.max_z),
        ):
            if params.get(axis) is None:
                continue
            value = _number(params[axis], axis)
            if not low <= value <= high:
                raise MotionError(f"{axis}={value} is outside {low} to {high}")
            current = position.get(axis)
            if current is None:
                raise MotionError(f"Current {axis} position is unknown")
            if abs(value - current) > limits.max_step:
                raise MotionError(f"{axis} move is larger than the {limits.max_step} mm step limit")
            target[axis] = value
        if not target:
            raise MotionError("No target axis given")
        coordinates = " ".join(f"{axis.upper()}{value:.2f}" for axis, value in target.items())
        feedrate = Z_FEEDRATE if "z" in target else XY_FEEDRATE
        return _guards() + [
            Step("G90"),
            Step(f"G1 {coordinates} F{feedrate}", 90.0),
            Step("M400", 90.0),
            Step("M114"),
        ]

    if action in ("probe_point", "probe_mesh"):
        _require_clear(params)
        if not probe_detected:
            raise MotionError("Firmware did not report a bed probe")
        if action == "probe_mesh":
            return _guards() + [Step("G29", 600.0)] + _lift(limits) + [Step("M420 V")]
        point = []
        for axis, high in (("x", limits.max_x), ("y", limits.max_y)):
            value = _number(params.get(axis), axis)
            low = limits.probe_margin
            if not low <= value <= high - limits.probe_margin:
                raise MotionError(f"Probe {axis} must be {low} to {high - limits.probe_margin}")
            point.append(f"{axis.upper()}{value:.2f}")
        return _guards() + [Step(f"G30 {' '.join(point)}", 120.0, "probed")] + _lift(limits)

    raise MotionError("Unsupported motion action")
