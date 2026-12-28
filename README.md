# CircuitPrint Bridge

A Cloudflare-hosted, read-only MCP server and Windows serial bridge for monitoring a USB-connected Marlin 3D printer.

The first version is deliberately **read-only**. The Windows bridge sends a small allowlist of status queries and never accepts remote G-code. It does not move axes, heat the hotend/bed, home the printer, start a print, or change EEPROM settings.

## Architecture

- **Cloudflare Worker**: exposes a Streamable HTTP MCP endpoint at `/mcp`.
- **Cloudflare KV**: stores the latest printer snapshot.
- **Windows bridge**: owns the USB serial connection and posts telemetry to `/bridge/snapshot`.
- **MCP tools**: report connection status, temperatures, position, endstops, bed mesh, firmware/settings, and recent serial logs.

The Worker is stateless; KV holds the latest snapshot. There is no inbound connection to your PC and no port forwarding.

## Repository layout

- `src/index.ts` — Worker routes and MCP tools.
- `bridge/bridge.py` — Windows serial monitor.
- `bridge/requirements.txt` — Python dependency.
- `scripts/setup.ps1` — creates a virtual environment and installs dependencies.
- `scripts/run.ps1` — launches the bridge.
- `wrangler.toml` — Cloudflare Worker and KV configuration.

## Requirements

- Cloudflare account with Workers and KV enabled.
- Node.js 20+ and npm.
- Python 3.10+ on Windows.
- USB connection to a Marlin printer.
- The correct COM port and baud rate (many Ender 3 / TH3D setups use 115200, but verify yours).

## 1. Configure Cloudflare

From the repository folder:

```powershell
npm install
npx wrangler login
npx wrangler kv namespace create PRINTER_STATUS
```

Copy the returned namespace ID into `wrangler.toml`, replacing `REPLACE_WITH_KV_NAMESPACE_ID`.

Create two different random secrets:

```powershell
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

Run that command twice. Store the first output as the bridge token and the second as the MCP access token. Do not commit either token.

```powershell
npx wrangler secret put BRIDGE_TOKEN
npx wrangler secret put MCP_ACCESS_TOKEN
```

Paste the appropriate generated value when each command prompts you.

For local development, copy `.dev.vars.example` to `.dev.vars` and replace both placeholder values. Keep `.dev.vars` untracked; it is already ignored by Git.

Run locally:

```powershell
npm run dev
```

Deploy:

```powershell
npm run deploy
```

The Worker URL will look like:

```text
https://printer-monitoring.<your-subdomain>.workers.dev
```

The MCP endpoint is the same URL plus `/mcp`.

## 2. Set up the Windows bridge

Install the Python requirements:

```powershell
.\scripts\setup.ps1
```

Copy `.env.example` to `.env` in the repository root and fill in:

- `WORKER_URL`: your deployed Worker URL, without `/mcp`.
- `BRIDGE_TOKEN`: the first Cloudflare secret.
- `PRINTER_PORT`: your printer's COM port, such as `COM8`.
- `PRINTER_BAUD`: usually `115200` for this type of setup.

Example:

```ini
WORKER_URL=https://printer-monitoring.example.workers.dev
BRIDGE_TOKEN=your-bridge-token
PRINTER_PORT=COM8
PRINTER_BAUD=115200
```

Start the bridge:

```powershell
.\scripts\run.ps1
```

The bridge prints the serial device it opened and periodically posts telemetry. Stop it with Ctrl+C.

**Important:** only one program can own a serial COM port at a time. Close Pronterface, Cura serial monitoring, or other serial terminals before starting the bridge. To use Pronterface again, stop the bridge first.

## 3. Connect an MCP client

Use the endpoint:

```text
https://printer-monitoring.<your-subdomain>.workers.dev/mcp
```

The MCP endpoint requires an `Authorization: Bearer <MCP_ACCESS_TOKEN>` header. Use a Streamable HTTP MCP client that supports custom bearer headers, such as MCP Inspector.

The initial implementation uses a bearer token for private testing with clients that let you set custom authorization headers (for example, MCP Inspector). **This bearer-token mode is not directly compatible with ChatGPT custom MCP authentication:** ChatGPT does not accept customer-provided API keys and expects an OAuth 2.1 authorization-code + PKCE flow. A Workers OAuth Provider integration is a required follow-up before connecting this server to ChatGPT.

## MCP tools

- `printer_status` — live/offline state, temperatures, position, firmware identity, and serial connection.
- `printer_endstops` — most recently reported endstop states.
- `printer_bed_mesh` — most recently reported bilinear mesh and leveling state.
- `printer_firmware_settings` — selected read-only firmware settings from `M503`.
- `printer_recent_logs` — recent serial output received by the bridge.

Data is considered online only while a bridge snapshot is newer than 20 seconds.

## Safety and limitations

- This version has **no remote G-code execution tool**.
- The bridge sends only `M105`, `M114`, `M119`, `M420 V`, and an occasional `M503`. These are status/configuration queries.
- The bridge never sends `G28`, `G29`, `G1`, `M104`, `M109`, `M140`, `M190`, or `M500`.
- Keep the printer supervised while powered. This project is a monitor, not a printer safety controller.
- If serial communication fails, the bridge reports the error and reconnects. It does not try alternate baud rates or execute recovery motion.
- Do not publish your bridge token or MCP token. Rotate both if exposed.

## Development

```powershell
npm run typecheck
npm run dev
```

See [Cloudflare's remote MCP server guide](https://developers.cloudflare.com/agents/model-context-protocol/guides/remote-mcp-server/) and [MCP tool documentation](https://developers.cloudflare.com/agents/model-context-protocol/protocol/tools/).
