# CircuitPrint Bridge

A Cloudflare-hosted, OAuth-protected MCP server and Windows USB serial bridge for monitoring a Marlin 3D printer (starting with the original Ender 3).

The first release is deliberately **read-only**. The Windows bridge has a hard-coded status-command allowlist and never accepts remote G-code. It cannot move axes, home the printer, heat the bed or hotend, start a print, or change EEPROM settings.

## Architecture

- **Cloudflare Worker** hosts the Streamable HTTP MCP endpoint at `/mcp` and the OAuth 2.1 authorization server.
- **One Cloudflare KV namespace (`OAUTH_KV`)** stores OAuth tokens/clients/grants and the latest printer snapshot under the `printer:` key prefix. No second namespace or traditional database is needed.
- **Windows bridge** owns the USB serial connection and posts read-only telemetry to `/bridge/snapshot`.
- **GitHub OAuth** signs in the configured printer owner and validates the account before issuing a read-only token to ChatGPT.

No inbound connection to the PC or router port forwarding is needed. The Windows bridge makes outbound HTTPS requests to Cloudflare.

## Repository layout

- `src/index.ts` — Worker routes, OAuth flow, and MCP tools.
- `bridge/bridge.py` — Windows serial monitor.
- `bridge/requirements.txt` — Python dependency.
- `scripts/setup.ps1` — creates a virtual environment and installs dependencies.
- `scripts/run.ps1` — launches the bridge.
- `wrangler.toml` — Worker URLs and KV bindings.
- `.env.example` — Windows bridge configuration template.
- `.dev.vars.example` — local Worker secret template.

## Requirements

- Cloudflare account with Workers and KV enabled.
- Node.js 20+ and npm.
- Python 3.10+ on Windows.
- A GitHub OAuth App (used only to confirm the configured owner account).
- USB connection to a Marlin printer.
- Correct COM port and baud rate. The bridge defaults to 115200 baud; verify your printer's setting.

## 1. Configure GitHub sign-in

Create a GitHub OAuth App in **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**.

Use these values:

- **Application name:** CircuitPrint Bridge
- **Homepage URL:** the `ISSUER` URL from `wrangler.toml`
- **Authorization callback URL:** the exact `GITHUB_REDIRECT_URI` from `wrangler.toml`

Save the OAuth App. Copy its Client ID into `GITHUB_CLIENT_ID` in `wrangler.toml`. Keep its Client Secret private; it will be added as a Cloudflare secret in a later step.

The OAuth flow allows only the GitHub login configured by `GITHUB_OWNER_LOGIN`. The default is `finalcircuitgame-crypto`; change it to the exact GitHub username you intend to authorize, if needed.

## 2. Configure Cloudflare

From the repository folder:

```powershell
npm install
npx wrangler login
npx wrangler kv namespace create OAUTH_KV
```

Copy the namespace ID returned by Wrangler into the `OAUTH_KV` binding in `wrangler.toml`.

Replace every `YOUR-SUBDOMAIN` placeholder in `wrangler.toml` with your actual Cloudflare Workers subdomain. Keep these URLs consistent:

- `ISSUER`: the Worker origin, without a path.
- `MCP_RESOURCE`: the exact MCP endpoint URL ending in `/mcp`.
- `GITHUB_REDIRECT_URI`: the same Worker's `/callback` URL.

Set the two private values as Worker secrets:

```powershell
npx wrangler secret put BRIDGE_TOKEN
npx wrangler secret put GITHUB_CLIENT_SECRET
```

Generate a long random value for `BRIDGE_TOKEN` and paste it when prompted. Paste the GitHub OAuth App's Client Secret for `GITHUB_CLIENT_SECRET`. Neither secret belongs in Git.

For local Worker development, copy `.dev.vars.example` to `.dev.vars` and replace the placeholders. The file is ignored by Git.

Check types and deploy:

```powershell
npm run typecheck
npm run deploy
```

The same `OAUTH_KV` namespace stores OAuth records and printer telemetry. Printer snapshots use the `printer:latest` key; OAuth records use the library's own key prefixes. The two data types do not overwrite each other.

The Worker URL will look like:

```text
https://printer-monitoring.<your-subdomain>.workers.dev
```

Check `https://printer-monitoring.<your-subdomain>.workers.dev/health` to verify the Worker is running. The MCP endpoint is the same URL plus `/mcp`.

## 3. Set up the Windows bridge

Copy `.env.example` to `.env` in the repository root and fill in:

- `WORKER_URL`: the deployed Worker URL, without `/mcp`.
- `BRIDGE_TOKEN`: the same value saved as the Cloudflare `BRIDGE_TOKEN` secret.
- `PRINTER_PORT`: the printer's COM port, such as `COM8`.
- `PRINTER_BAUD`: usually `115200` for this type of setup.

Example:

```ini
WORKER_URL=https://printer-monitoring.example.workers.dev
BRIDGE_TOKEN=your-long-random-bridge-token
PRINTER_PORT=COM8
PRINTER_BAUD=115200
```

Install the bridge dependency:

```powershell
.\scripts\setup.ps1
```

Start the bridge:

```powershell
.\scripts\run.ps1
```

The bridge lists detected serial ports if no COM port is configured, then asks you to type `YES` before opening the selected serial port. Stop it with Ctrl+C.

**Only one program can own a serial COM port at a time.** Close Pronterface, Cura serial monitoring, or other serial terminals before starting the bridge. Stop the bridge before using Pronterface again.

## 4. Connect ChatGPT

On ChatGPT web, open the custom MCP/plugin connection flow where it is available for your account or workspace:

1. Add a custom MCP server.
2. Set the server URL to `https://printer-monitoring.<your-subdomain>.workers.dev/mcp`.
3. Choose **OAuth** authentication.
4. Complete the sign-in in the browser. The authorization screen shows the requesting client and requested scopes; continue with GitHub and sign in using the account configured as `GITHUB_OWNER_LOGIN`.
5. Approve the read-only `mcp:read` permission.

This Worker supports Client ID Metadata Documents and Dynamic Client Registration for MCP clients. It uses OAuth 2.1 authorization code + PKCE between ChatGPT and the Worker. ChatGPT's custom MCP/plugin availability and setup controls can depend on the account or workspace.

## MCP tools

- `printer_status` — connection state, firmware identity, hotend/bed temperatures, position, and last telemetry time.
- `printer_endstops` — latest `M119` readings, including `z_min`.
- `printer_bed_mesh` — latest `M420 V` bilinear mesh and leveling state.
- `printer_firmware_settings` — read-only firmware settings reported by `M503`.
- `printer_recent_logs` — latest serial output and warnings.

The printer is shown as online only while the bridge has sent a snapshot within the last 20 seconds.

## Safety and limitations

- There is **no remote G-code execution tool** in this version.
- The bridge sends only `M115`, `M503`, `M105`, `M114`, `M119`, and `M420 V`. These are identification or status/reporting commands.
- It never sends `G28`, `G29`, `G1`, `M104`, `M109`, `M140`, `M190`, `M500`, or arbitrary G-code.
- The cloud API cannot send commands to the serial bridge. The only accepted cloud-to-PC traffic is the bridge's authenticated telemetry POST.
- Keep the printer supervised while powered. This project is a monitor, not a printer safety controller.
- If serial communication fails, the bridge reports the error and reconnects. It does not try alternate baud rates or execute recovery motion.
- Never commit `.env`, `.dev.vars`, or secrets. Rotate the bridge token and GitHub OAuth secret if they are exposed.

## Development

```powershell
npm run typecheck
npm run dev
```

Official references: [Cloudflare remote MCP servers](https://developers.cloudflare.com/agents/model-context-protocol/guides/remote-mcp-server/), [Cloudflare MCP authorization](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/), and [OpenAI custom MCP servers](https://developers.openai.com/api/docs/guides/custom-mcp-server).
