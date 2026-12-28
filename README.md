# CircuitPrint Bridge

A Cloudflare Worker MCP server and Windows USB serial bridge for monitoring a Marlin 3D printer and issuing guarded print controls (starting with the original Ender 3).

## Architecture

- Cloudflare Worker hosts the MCP endpoint at `/mcp` and accepts telemetry at `/bridge/snapshot`.
- A Durable Object stores the latest snapshot and the one-shot command slot.
- The Windows bridge owns the USB serial connection and sends status snapshots to Cloudflare over HTTPS.
- No inbound connection to the PC or router port forwarding is needed.

Bridge endpoints require `BRIDGE_TOKEN` when that Worker secret is set. Without it they are unauthenticated and remote motion stays off. The telemetry endpoint validates the request method, JSON, schema version, payload size, and basic connection status. Anyone who discovers the endpoint could still submit fabricated telemetry, so this is suitable for a personal monitoring project—not a security boundary or safety controller.

## Requirements

- Cloudflare Workers with Durable Objects.
- Node.js 20+ and npm (only needed for local development/deployment).
- Python 3.10+ on Windows.
- USB connection to a Marlin printer.

## Cloudflare setup

Deploy through the connected GitHub integration, or run:

```powershell
npm install
npm run typecheck
npm run deploy
```

Check `https://YOUR-WORKER.workers.dev/health` to verify the Worker. The MCP endpoint is the same URL plus `/mcp`.

## Windows bridge setup

Copy `.env.example` to `.env` in the repository root. Set:

- `WORKER_URL`: your deployed Worker URL, without `/mcp`.
- `PRINTER_PORT`: the printer's COM port (for example, `COM6`).
- `PRINTER_BAUD`: usually `115200`.

Then run:

```powershell
.\scripts\setup.ps1
.\scripts\run.ps1
```

The bridge lists detected serial ports if no COM port is configured, then asks you to type `YES` before opening the selected serial port. Stop it with Ctrl+C.

Only one program can own a serial COM port at a time. Close Pronterface, Cura serial monitoring, or other serial terminals before starting the bridge.

## Remote motion

1. Generate two long random strings, then run `npx wrangler secret put MCP_KEY` and `npx wrangler secret put BRIDGE_TOKEN`.
2. In `.env`, set the same `BRIDGE_TOKEN`, set `ENABLE_MOTION=1`, and check `MAX_X`, `MAX_Y`, `MAX_Z`.
3. Restart the bridge and type `ARM` when asked.
4. Point your MCP client at `https://YOUR-WORKER.workers.dev/mcp/YOUR_MCP_KEY`. Treat that URL as a password. Plain `/mcp` has no motion tools.

Motion tools: `printer_motion_status`, `printer_home`, `printer_move`, `printer_probe_point`, `printer_probe_mesh`, `printer_stop`.

Bridge-enforced safeguards: no SD print running, hotend target 0, not paused, homed within 9 minutes, coordinates inside limits, at most 50 mm per axis per move, Z never below 5 mm on moves, fixed feedrates, no extrusion. Any error, timeout, stop, print control, or printer restart clears the homed state.

Probing needs a probe such as a BLTouch or CR Touch. A stock Ender 3 has none. `printer_stop` only interrupts a move in progress if the firmware has `EMERGENCY_PARSER`; check `emergencyParser` in the motion status. Homing over an object on the bed can crash the nozzle into it, so check the bed yourself.

## MCP tools

- `printer_status` — connection state, firmware identity, temperatures, position, and last telemetry time.
- `printer_endstops` — latest `M119` readings.
- `printer_bed_mesh` — latest `M420 V` mesh and leveling state.
- `printer_firmware_settings` — read-only firmware settings reported by `M503`.
- `printer_recent_logs` — latest serial output and warnings.
- `printer_preflight` — read-only telemetry checks for stale data, endstop anomalies, bed mesh quality, position, and temperature readings.
- `printer_pause` — pause an active print.
- `printer_resume` — resume a paused print.
- `printer_cancel` — cancel an active print (destructive).

The printer is online only while the bridge has sent a snapshot within the last 20 seconds.

## Safety and limitations

- The cloud never sends G-code for motion. It sends a named action, and the bridge validates it and builds the commands. Heater commands and EEPROM writes are never sent.
- Queued commands are delivered once and expire after 15 seconds.
- Keep the printer supervised while powered. This project is a monitor, not a printer safety controller.
- Never commit `.env` or other local configuration files.

## Development

```powershell
npm run typecheck
npm run dev
```
