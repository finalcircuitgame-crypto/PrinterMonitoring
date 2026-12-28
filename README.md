# CircuitPrint Bridge

A Cloudflare Worker MCP server and Windows USB serial bridge for monitoring a Marlin 3D printer and issuing guarded print controls (starting with the original Ender 3).

## Architecture

- Cloudflare Worker hosts the MCP endpoint at `/mcp` and accepts telemetry at `/bridge/snapshot`.
- Cloudflare KV stores the latest printer snapshot under `printer:latest`.
- The Windows bridge owns the USB serial connection and sends status snapshots to Cloudflare over HTTPS.
- No inbound connection to the PC or router port forwarding is needed.

The telemetry endpoint is intentionally unauthenticated to keep setup simple. It validates the request method, JSON, schema version, payload size, and basic connection status. Anyone who discovers the endpoint could still submit fabricated telemetry, so this is suitable for a personal monitoring project—not a security boundary or safety controller.

## Requirements

- Cloudflare Workers and KV.
- Node.js 20+ and npm (only needed for local development/deployment).
- Python 3.10+ on Windows.
- USB connection to a Marlin printer.

## Cloudflare setup

The Worker uses the existing KV namespace binding `APP_KV`. Keep the namespace ID in `wrangler.toml` unchanged.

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

- The bridge has a hard-coded allowlist: status queries (`M115`, `M503`, `M105`, `M114`, `M119`, `M420 V`) plus print controls (`M25` pause, `M24` resume, `M524` cancel).
- It never sends `G28`, `G29`, `G1`, heater commands, EEPROM writes, or arbitrary G-code. The cloud command slot accepts one short-lived queued action at a time and expires after 30 seconds.
- The cloud API does not accept arbitrary G-code. It exposes only pause, resume, and cancel print controls. `printer_preflight` reports telemetry problems but is not a hardware safety certification.
- Keep the printer supervised while powered. This project is a monitor, not a printer safety controller.
- Never commit `.env` or other local configuration files.

## Development

```powershell
npm run typecheck
npm run dev
```
