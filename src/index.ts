import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";

interface Env {
  PRINTER_STATUS: KVNamespace;
  BRIDGE_TOKEN: string;
  MCP_ACCESS_TOKEN: string;
}

interface PrinterSnapshot {
  schemaVersion: number;
  receivedAt?: string;
  bridgeStartedAt?: string;
  connection?: {
    connected?: boolean;
    port?: string;
    baudRate?: number;
    deviceDescription?: string;
  };
  firmware?: {
    name?: string;
    version?: string;
    buildDate?: string;
    settings?: Record<string, string>;
  };
  temperatures?: {
    hotend?: { current?: number; target?: number };
    bed?: { current?: number; target?: number };
  };
  position?: { x?: number; y?: number; z?: number; e?: number };
  endstops?: Record<string, string>;
  bedMesh?: {
    type?: string;
    rows?: number[][];
    levelingEnabled?: boolean | null;
    capturedAt?: string;
  };
  levelingEnabled?: boolean | null;
  logs?: string[];
  lastQuery?: string;
  warnings?: string[];
}

const SNAPSHOT_KEY = "latest";
const ONLINE_WINDOW_MS = 20_000;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function safeEqual(left: string, right: string): boolean {
  if (!left || !right || left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function hasBearer(request: Request, token: string): boolean {
  if (!token) return false;
  const header = request.headers.get("authorization") ?? "";
  const prefix = "Bearer ";
  return header.startsWith(prefix) && safeEqual(header.slice(prefix.length), token);
}

async function readSnapshot(env: Env): Promise<PrinterSnapshot | null> {
  return (await env.PRINTER_STATUS.get(SNAPSHOT_KEY, "json")) as PrinterSnapshot | null;
}

function snapshotAgeMs(snapshot: PrinterSnapshot | null): number | null {
  if (!snapshot?.receivedAt) return null;
  const timestamp = Date.parse(snapshot.receivedAt);
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, Date.now() - timestamp);
}

function isOnline(snapshot: PrinterSnapshot | null): boolean {
  const age = snapshotAgeMs(snapshot);
  return Boolean(snapshot?.connection?.connected && age !== null && age < ONLINE_WINDOW_MS);
}

function result(value: unknown) {
  return {
    structuredContent: value,
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

function createServer(env: Env): McpServer {
  const server = new McpServer({
    name: "CircuitPrint Bridge",
    version: "0.1.0",
  });

  server.registerTool(
    "printer_status",
    {
      description:
        "Read the current USB printer bridge state, Marlin firmware identity, hotend and bed temperatures, current position, and last telemetry time. This tool is read-only.",
    },
    async () => {
      const snapshot = await readSnapshot(env);
      const ageMs = snapshotAgeMs(snapshot);
      return result({
        online: isOnline(snapshot),
        ageSeconds: ageMs === null ? null : Math.round(ageMs / 1000),
        snapshot: snapshot ?? null,
        note: snapshot
          ? "Online means the Windows bridge sent a snapshot within the last 20 seconds."
          : "No Windows bridge has reported to this Worker yet.",
      });
    },
  );

  server.registerTool(
    "printer_endstops",
    {
      description:
        "Read the most recently polled Marlin endstop states (for example x_min, y_min, and z_min). Does not move the printer or deploy the probe.",
    },
    async () => {
      const snapshot = await readSnapshot(env);
      return result({
        online: isOnline(snapshot),
        receivedAt: snapshot?.receivedAt ?? null,
        endstops: snapshot?.endstops ?? {},
        lastQuery: snapshot?.lastQuery ?? null,
      });
    },
  );

  server.registerTool(
    "printer_bed_mesh",
    {
      description:
        "Read the most recently reported Marlin bed leveling mesh and leveling-enabled state. This reads cached data and does not run G29 or change leveling.",
    },
    async () => {
      const snapshot = await readSnapshot(env);
      return result({
        online: isOnline(snapshot),
        receivedAt: snapshot?.receivedAt ?? null,
        bedMesh: snapshot?.bedMesh ?? null,
        levelingEnabled: snapshot?.levelingEnabled ?? null,
      });
    },
  );

  server.registerTool(
    "printer_firmware_settings",
    {
      description:
        "Read selected firmware settings collected from Marlin M503 and firmware identity. This does not change EEPROM settings.",
    },
    async () => {
      const snapshot = await readSnapshot(env);
      return result({
        online: isOnline(snapshot),
        receivedAt: snapshot?.receivedAt ?? null,
        firmware: snapshot?.firmware ?? null,
      });
    },
  );

  server.registerTool(
    "printer_recent_logs",
    {
      description:
        "Read the most recent serial log lines captured by the Windows bridge. Returns up to 100 lines. This is read-only.",
    },
    async () => {
      const snapshot = await readSnapshot(env);
      return result({
        online: isOnline(snapshot),
        receivedAt: snapshot?.receivedAt ?? null,
        logs: snapshot?.logs ?? [],
        warnings: snapshot?.warnings ?? [],
      });
    },
  );

  return server;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/health") {
      const snapshot = await readSnapshot(env);
      const ageMs = snapshotAgeMs(snapshot);
      return json({
        service: "CircuitPrint Bridge",
        version: "0.1.0",
        connected: isOnline(snapshot),
        lastSeen: snapshot?.receivedAt ?? null,
        ageSeconds: ageMs === null ? null : Math.round(ageMs / 1000),
        mcpEndpoint: "/mcp",
      });
    }

    if (url.pathname === "/bridge/snapshot" && request.method === "POST") {
      if (!hasBearer(request, env.BRIDGE_TOKEN)) {
        return json({ error: "Unauthorized bridge" }, 401);
      }

      const declaredLength = Number(request.headers.get("content-length") ?? "0");
      if (declaredLength > 65_536) {
        return json({ error: "Snapshot is too large" }, 413);
      }

      let parsed: unknown;
      try {
        const raw = await request.text();
        if (raw.length > 65_536) return json({ error: "Snapshot is too large" }, 413);
        parsed = JSON.parse(raw);
      } catch {
        return json({ error: "Invalid JSON snapshot" }, 400);
      }

      if (
        typeof parsed !== "object" ||
        parsed === null ||
        (parsed as Record<string, unknown>).schemaVersion !== 1
      ) {
        return json({ error: "Unsupported snapshot schema" }, 400);
      }

      const snapshot = parsed as PrinterSnapshot;
      snapshot.receivedAt = new Date().toISOString();
      await env.PRINTER_STATUS.put(SNAPSHOT_KEY, JSON.stringify(snapshot), {
        expirationTtl: 60,
      });

      return json({ accepted: true, receivedAt: snapshot.receivedAt });
    }

    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      if (!hasBearer(request, env.MCP_ACCESS_TOKEN)) {
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "www-authenticate": 'Bearer realm="CircuitPrint Bridge"',
            "cache-control": "no-store",
          },
        });
      }

      const handler = createMcpHandler(() => createServer(env), { route: "/mcp" });
      return handler(request, env, ctx);
    }

    return json({ error: "Not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
