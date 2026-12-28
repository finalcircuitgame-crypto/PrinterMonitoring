from __future__ import annotations

import argparse
import json
import os
import re
import signal
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import serial
from serial.tools import list_ports

ROOT = Path(__file__).resolve().parents[1]
ENV_FILE = ROOT / ".env"

# This allowlist is intentional. Never accept G-code from the cloud.
POLL_COMMANDS = ("M105", "M114", "M119", "M420 V")
STARTUP_COMMANDS = ("M115", "M503", "M105", "M114", "M119", "M420 V")
SERIAL_BAUD_DEFAULT = 115200
SERIAL_TIMEOUT_SECONDS = 0.15
COMMAND_TIMEOUT_SECONDS = 5.0
POLL_DELAY_SECONDS = 0.35
HEARTBEAT_SECONDS = 2.0
REMOTE_COMMAND_POLL_SECONDS = 0.5
REMOTE_COMMANDS = {"M25", "M24", "M524"}
M503_REFRESH_SECONDS = 300.0
MAX_LOG_LINES = 100

ROW_RE = re.compile(
    r"^\s*(\d+)\s+([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s*$"
)
TEMP_RE = re.compile(r"\bT:([-+]?\d+(?:\.\d+)?)\s*(?:/\s*([-+]?\d+(?:\.\d+)?))?")
BED_TEMP_RE = re.compile(r"\bB:([-+]?\d+(?:\.\d+)?)\s*(?:/\s*([-+]?\d+(?:\.\d+)?))?")
POSITION_RE = re.compile(r"\b([XYZE]):\s*([-+]?\d+(?:\.\d+)?)", re.IGNORECASE)
ENDSTOP_RE = re.compile(r"^\s*([a-zA-Z0-9_]+):\s*(TRIGGERED|open)\s*$", re.IGNORECASE)


def load_dotenv() -> None:
    """Load simple KEY=VALUE entries from the repository-root .env file."""
    if not ENV_FILE.exists():
        return
    for raw_line in ENV_FILE.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def print_ports() -> list[Any]:
    ports = list(list_ports.comports())
    if not ports:
        print("No serial ports were found.")
        return []

    print("\nAvailable serial ports:")
    for index, port in enumerate(ports, start=1):
        identity = ""
        if port.vid is not None and port.pid is not None:
            identity = f"  VID:PID={port.vid:04X}:{port.pid:04X}"
        print(f"  {index}. {port.device} — {port.description}{identity}")
    return ports


def choose_port(requested: str | None) -> tuple[str, str]:
    ports = print_ports()
    if requested:
        match = next((item for item in ports if item.device.upper() == requested.upper()), None)
        description = match.description if match else "Manually specified serial port"
        return requested, description

    if len(ports) == 1:
        selected = ports[0]
        print(f"\nAutomatically selecting {selected.device}.")
        return selected.device, selected.description

    if not ports:
        raise RuntimeError("No serial ports found. Connect the printer and check Device Manager.")

    while True:
        choice = input("\nEnter the number of the printer's COM port (or its name, e.g. COM8): ").strip()
        if choice.upper().startswith("COM"):
            match = next((item for item in ports if item.device.upper() == choice.upper()), None)
            return choice, match.description if match else "Manually selected serial port"
        if choice.isdigit() and 1 <= int(choice) <= len(ports):
            selected = ports[int(choice) - 1]
            return selected.device, selected.description
        print("That selection was not in the list. Try again.")


class PrinterBridge:
    def __init__(self, port: str, description: str, baud: int, worker_url: str):
        self.port = port
        self.description = description
        self.baud = baud
        self.worker_url = worker_url.rstrip("/")
        self.stop_event = threading.Event()
        self.lock = threading.Lock()
        self.serial_port: serial.Serial | None = None
        self.pending_command: str | None = None
        self.pending_since = 0.0
        self.next_command_at = 0.0
        self.poll_index = 0
        self.startup_queue = deque(STARTUP_COMMANDS)
        self.last_m503_at = 0.0
        self.next_remote_poll_at = 0.0
        self.mesh_rows: list[list[float]] = []
        self.state: dict[str, Any] = {
            "schemaVersion": 1,
            "bridgeStartedAt": utc_now(),
            "connection": {
                "connected": False,
                "port": port,
                "baudRate": baud,
                "deviceDescription": description,
            },
            "firmware": {"settings": {}},
            "temperatures": {
                "hotend": {"current": None, "target": None},
                "bed": {"current": None, "target": None},
            },
            "position": {},
            "endstops": {},
            "bedMesh": None,
            "levelingEnabled": None,
            "logs": [],
            "warnings": [],
            "lastQuery": None,
        }
        self.logs: deque[str] = deque(maxlen=MAX_LOG_LINES)
        self.warnings: deque[str] = deque(maxlen=20)

    def add_log(self, line: str) -> None:
        clean = line.strip()
        if not clean:
            return
        timestamped = f"[{datetime.now().astimezone().strftime('%H:%M:%S')}] {clean}"
        with self.lock:
            self.logs.append(timestamped)
            self.state["logs"] = list(self.logs)
        print(clean)

    def add_warning(self, message: str) -> None:
        stamp = f"[{datetime.now().astimezone().strftime('%H:%M:%S')}] {message}"
        with self.lock:
            self.warnings.append(stamp)
            self.state["warnings"] = list(self.warnings)
        print(f"WARNING: {message}", file=sys.stderr)

    def update_state(self, **values: Any) -> None:
        with self.lock:
            self.state.update(values)
            self.state["logs"] = list(self.logs)
            self.state["warnings"] = list(self.warnings)

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            copied = json.loads(json.dumps(self.state))
            copied["logs"] = list(self.logs)
            copied["warnings"] = list(self.warnings)
            copied["connection"]["connected"] = self.serial_port is not None and self.serial_port.is_open
        return copied

    def send_status_command(self, command: str) -> None:
        if command not in set(POLL_COMMANDS + STARTUP_COMMANDS):
            raise ValueError("Blocked non-allowlisted printer command")
        if not self.serial_port or not self.serial_port.is_open:
            return
        self.serial_port.write((command + "\n").encode("ascii"))
        self.serial_port.flush()
        self.pending_command = command
        self.pending_since = time.monotonic()
        self.update_state(lastQuery=command)
        print(f"\n> {command}")


    def poll_remote_command(self) -> bool:
        """Fetch and execute one fixed, non-motion print-control action."""
        now = time.monotonic()
        if now < self.next_remote_poll_at or self.pending_command:
            return False
        self.next_remote_poll_at = now + REMOTE_COMMAND_POLL_SECONDS
        if not self.serial_port or not self.serial_port.is_open:
            return False

        request = urllib.request.Request(
            self.worker_url + "/bridge/command",
            headers={"user-agent": "CircuitPrint-Bridge/0.3.0 (guarded print controls)"},
            method="GET",
        )
        try:
            with urllib.request.urlopen(request, timeout=1.5) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except Exception as exc:
            self.add_warning(f"Remote command check failed: {exc}")
            return False

        command = payload.get("command")
        if command not in REMOTE_COMMANDS:
            return False

        try:
            self.serial_port.write((command + "\n").encode("ascii"))
            self.serial_port.flush()
            self.pending_command = command
            self.pending_since = time.monotonic()
            self.update_state(lastQuery=command)
            self.add_log(f"Remote print-control command sent: {command}")
            return True
        except (serial.SerialException, OSError) as exc:
            self.add_warning(f"Could not send remote print-control command {command}: {exc}")
            return False

    def choose_next_command(self) -> str:
        if self.startup_queue:
            command = self.startup_queue.popleft()
            if command == "M503":
                self.last_m503_at = time.monotonic()
            return command
        if time.monotonic() - self.last_m503_at >= M503_REFRESH_SECONDS:
            self.last_m503_at = time.monotonic()
            return "M503"
        command = POLL_COMMANDS[self.poll_index]
        self.poll_index = (self.poll_index + 1) % len(POLL_COMMANDS)
        return command

    def parse_line(self, line: str) -> None:
        text = line.strip()
        if not text:
            return

        self.add_log(text)
        self.update_state(lastSerialResponseAt=utc_now())

        if text.startswith("FIRMWARE_NAME:"):
            name = text.split("FIRMWARE_NAME:", 1)[1].strip()
            self.update_state(firmware={"name": name, "settings": self.state["firmware"].get("settings", {})})

        temp = TEMP_RE.search(text)
        bed_temp = BED_TEMP_RE.search(text)
        if temp or bed_temp:
            with self.lock:
                if temp:
                    self.state["temperatures"]["hotend"] = {
                        "current": float(temp.group(1)),
                        "target": float(temp.group(2)) if temp.group(2) is not None else None,
                    }
                if bed_temp:
                    self.state["temperatures"]["bed"] = {
                        "current": float(bed_temp.group(1)),
                        "target": float(bed_temp.group(2)) if bed_temp.group(2) is not None else None,
                    }

        if "Bilinear Leveling Grid:" in text:
            self.mesh_rows = []

        row_match = ROW_RE.match(text)
        if row_match:
            row_index = int(row_match.group(1))
            row_values = [float(row_match.group(i)) for i in range(2, 5)]
            while len(self.mesh_rows) <= row_index:
                self.mesh_rows.append([])
            self.mesh_rows[row_index] = row_values
            if len(self.mesh_rows) >= 3 and all(len(row) == 3 for row in self.mesh_rows[:3]):
                with self.lock:
                    self.state["bedMesh"] = {
                        "type": "bilinear",
                        "rows": [list(row) for row in self.mesh_rows[:3]],
                        "capturedAt": utc_now(),
                    }

        leveling_match = re.search(r"Bed Leveling\s+(On|Off)", text, re.IGNORECASE)
        if leveling_match:
            self.update_state(levelingEnabled=leveling_match.group(1).lower() == "on")
            with self.lock:
                if isinstance(self.state.get("bedMesh"), dict):
                    self.state["bedMesh"]["levelingEnabled"] = self.state["levelingEnabled"]

        endstop_match = ENDSTOP_RE.match(text)
        if endstop_match:
            with self.lock:
                self.state["endstops"][endstop_match.group(1)] = endstop_match.group(2).upper()

        if re.search(r"\b[XYZE]:\s*[-+]?\d", text, re.IGNORECASE):
            coordinates = {match.group(1).lower(): float(match.group(2)) for match in POSITION_RE.finditer(text)}
            if coordinates:
                with self.lock:
                    self.state["position"].update(coordinates)

        setting_match = re.match(r"^\s*((?:M\d+|G29\s+W)\b.*)$", text)
        if setting_match:
            setting = setting_match.group(1).strip()
            with self.lock:
                settings = dict(self.state["firmware"].get("settings", {}))
                settings[setting.split()[0]] = setting
                self.state["firmware"]["settings"] = settings

        if text.lower().startswith("error:"):
            self.add_warning(text)

        if text.lower() == "ok" or text.lower().startswith("ok "):
            self.pending_command = None
            self.next_command_at = time.monotonic() + POLL_DELAY_SECONDS
        elif text.lower().startswith("error:"):
            self.pending_command = None
            self.next_command_at = time.monotonic() + POLL_DELAY_SECONDS

    def open_serial(self) -> None:
        port = serial.Serial()
        port.port = self.port
        port.baudrate = self.baud
        port.timeout = SERIAL_TIMEOUT_SECONDS
        port.write_timeout = 2
        # Avoid deliberately toggling the printer's reset line on open.
        port.dtr = False
        port.rts = False
        port.open()
        self.serial_port = port
        self.pending_command = None
        self.next_command_at = time.monotonic() + 2.0
        self.update_state(connection={
            "connected": True,
            "port": self.port,
            "baudRate": self.baud,
            "deviceDescription": self.description,
        })
        self.add_log(f"Serial connected: {self.port} ({self.description}) at {self.baud} baud.")
        self.add_log("Monitoring plus guarded print controls enabled. Remote actions are limited to pause, resume, and cancel; no motion or heater commands are available.")

    def close_serial(self) -> None:
        if self.serial_port:
            try:
                self.serial_port.close()
            except serial.SerialException:
                pass
        self.serial_port = None
        self.update_state(connection={
            "connected": False,
            "port": self.port,
            "baudRate": self.baud,
            "deviceDescription": self.description,
        })

    def serial_loop(self) -> None:
        while not self.stop_event.is_set():
            try:
                if not self.serial_port or not self.serial_port.is_open:
                    self.open_serial()

                assert self.serial_port is not None
                raw = self.serial_port.readline()
                if raw:
                    line = raw.decode("utf-8", errors="replace").strip()
                    self.parse_line(line)

                now = time.monotonic()
                if self.pending_command and now - self.pending_since > COMMAND_TIMEOUT_SECONDS:
                    self.add_warning(f"No response to {self.pending_command} within {COMMAND_TIMEOUT_SECONDS:.0f}s.")
                    self.pending_command = None
                    self.next_command_at = now + 1.0

                remote_sent = self.poll_remote_command()
                if not remote_sent and not self.pending_command and now >= self.next_command_at:
                    self.send_status_command(self.choose_next_command())

            except (serial.SerialException, OSError) as exc:
                self.add_warning(f"Serial connection problem: {exc}")
                self.close_serial()
                self.stop_event.wait(3.0)
            except Exception as exc:
                self.add_warning(f"Unexpected bridge error: {exc}")
                self.stop_event.wait(1.0)

        self.close_serial()

    def heartbeat_loop(self) -> None:
        while not self.stop_event.is_set():
            try:
                body = json.dumps(self.snapshot(), separators=(",", ":")).encode("utf-8")
                request = urllib.request.Request(
                    self.worker_url + "/bridge/snapshot",
                    data=body,
                    headers={
                        "content-type": "application/json",
                        "user-agent": "CircuitPrint-Bridge/0.2.0 (read-only printer telemetry)",
                    },
                    method="POST",
                )
                with urllib.request.urlopen(request, timeout=5) as response:
                    response.read()
                print("\rCloud heartbeat: OK                    ", end="", flush=True)
            except urllib.error.HTTPError as exc:
                # Include the response body so Cloudflare Access/WAF errors can be
                # distinguished from the Worker’s own 401 token rejection.
                try:
                    detail = exc.read().decode("utf-8", errors="replace").strip()
                except Exception:
                    detail = ""
                detail = re.sub(r"\\s+", " ", detail)[:500]
                suffix = f" Response: {detail}" if detail else ""
                self.add_warning(f"Cloud rejected bridge snapshot (HTTP {exc.code}).{suffix}")
            except Exception as exc:
                self.add_warning(f"Cloud heartbeat failed: {exc}")
            self.stop_event.wait(HEARTBEAT_SECONDS)

    def run(self) -> None:
        serial_thread = threading.Thread(target=self.serial_loop, name="printer-serial", daemon=True)
        heartbeat_thread = threading.Thread(target=self.heartbeat_loop, name="cloud-heartbeat", daemon=True)
        serial_thread.start()
        heartbeat_thread.start()
        print("\nCircuitPrint Bridge is running. Press Ctrl+C to stop.\n")
        try:
            while serial_thread.is_alive() and not self.stop_event.wait(0.5):
                pass
        except KeyboardInterrupt:
            print("\nStopping bridge...")
            self.stop_event.set()
        finally:
            self.stop_event.set()
            serial_thread.join(timeout=4)
            heartbeat_thread.join(timeout=4)


def main() -> int:
    load_dotenv()
    parser = argparse.ArgumentParser(description="USB serial bridge for Marlin printers with guarded print controls.")
    parser.add_argument("--port", default=os.getenv("PRINTER_PORT"), help="Printer COM port, e.g. COM8")
    parser.add_argument("--baud", type=int, default=int(os.getenv("PRINTER_BAUD", str(SERIAL_BAUD_DEFAULT))))
    args = parser.parse_args()

    worker_url = os.getenv("WORKER_URL", "").strip()
    if not worker_url.startswith("https://"):
        print("Set WORKER_URL in the repository-root .env file to your HTTPS Cloudflare Worker URL.", file=sys.stderr)
        return 2
    try:
        port, description = choose_port(args.port)
    except (RuntimeError, KeyboardInterrupt) as exc:
        print(str(exc), file=sys.stderr)
        return 2

    print("\nBefore continuing:")
    print("  - Close Pronterface and any other program using this COM port.")
    print("  - Keep the printer supervised while powered.")
    print("  - Remote controls are limited to pause, resume, and cancel print jobs.")\n    print("  - No remote motion, homing, probing, or heater commands are accepted.")
    confirm = input("\nOpen this serial connection? Type YES: ").strip()
    if confirm != "YES":
        print("Cancelled.")
        return 0

    bridge = PrinterBridge(port, description, args.baud, worker_url)
    signal.signal(signal.SIGINT, lambda *_: bridge.stop_event.set())
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, lambda *_: bridge.stop_event.set())
    bridge.run()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
