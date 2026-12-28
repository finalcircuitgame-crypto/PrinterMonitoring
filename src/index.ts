import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env as bindings } from "cloudflare:workers";

interface Env {
  APP_KV: KVNamespace;
}

interface PrinterSnapshot {
  schemaVersion: number;
  receivedAt?: string;
  lastSerialResponseAt?: string;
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
    hotend?: { current?: number | null; target?: number | null };
    bed?: { current?: number | null; target?: number | null };
  };
  position?: { x?: number; y?: number; z?: number; e?: number };
  endstops?: Record<string, string>;
  bedMesh?: {
    type?: string;
    rows?: number[][];
    levelingEnabled?: boolean | null;
    capturedAt?: string;
  } | null;
  levelingEnabled?: boolean | null;
  logs?: string[];
  lastQuery?: string | null;
  warnings?: string[];
}

const SNAPSHOT_KEY = "printer:latest";
const ONLINE_WINDOW_MS = 20_000;
const runtimeEnv = bindings as unknown as Env;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function readSnapshot(env: Env): Promise<PrinterSnapshot | null> {
  return (await env.APP_KV.get(SNAPSHOT_KEY, "json")) as PrinterSnapshot | null;
}

function snapshotAgeMs(snapshot: PrinterSnapshot | null): number | null {
  if (!snapshot?.receivedAt) return null;
  const timestamp = Date.parse(snapshot.receivedAt);
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, Date.now() - timestamp);
}

function isOnline(snapshot: PrinterSnapshot | null): boolean {
  const heartbeatAge = snapshotAgeMs(snapshot);
  const serialTimestamp = snapshot?.lastSerialResponseAt
    ? Date.parse(snapshot.lastSerialResponseAt)
    : Number.NaN;
  const serialAge = Number.isFinite(serialTimestamp)
    ? Math.max(0, Date.now() - serialTimestamp)
    : null;
  return Boolean(
    snapshot?.connection?.connected &&
    heartbeatAge !== null &&
    heartbeatAge < ONLINE_WINDOW_MS &&
    serialAge !== null &&
    serialAge < ONLINE_WINDOW_MS
  );
}

function toolResult(value: Record<string, unknown>) {
  return {
    structuredContent: value,
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

function createServer(): McpServer {
  const server = new McpServer({
    name: "CircuitPrint Bridge",
    version: "0.3.0",
  });

  const readOnly = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };

  server.registerTool(
    "printer_status",
    {
      description:
        "Use this to inspect the current USB bridge state, Marlin firmware identity, hotend and bed temperatures, current position, and last telemetry time. Read-only; it does not send commands to the printer.",
      annotations: readOnly,
    },
    async () => {
      const snapshot = await readSnapshot(runtimeEnv);
      const ageMs = snapshotAgeMs(snapshot);
      return toolResult({
        online: isOnline(snapshot),
        serialResponsive: Boolean(
          snapshot?.lastSerialResponseAt &&
          Date.now() - Date.parse(snapshot.lastSerialResponseAt) < ONLINE_WINDOW_MS
        ),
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
        "Use this to inspect the latest Marlin endstop states such as x_min, y_min, and z_min. Reads cached bridge telemetry; it does not deploy the probe or move the printer.",
      annotations: readOnly,
    },
    async () => {
      const snapshot = await readSnapshot(runtimeEnv);
      return toolResult({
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
        "Use this to inspect the most recently reported Marlin bed-leveling mesh and leveling-enabled state. Reads cached data only; it never runs G29 or changes leveling.",
      annotations: readOnly,
    },
    async () => {
      const snapshot = await readSnapshot(runtimeEnv);
      return toolResult({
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
        "Use this to inspect firmware identity and settings captured from the read-only M503 report. It does not change EEPROM settings.",
      annotations: readOnly,
    },
    async () => {
      const snapshot = await readSnapshot(runtimeEnv);
      return toolResult({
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
        "Use this to inspect the latest serial lines and warnings captured by the Windows bridge. Returns up to 100 log lines. Read-only.",
      annotations: readOnly,
    },
    async () => {
      const snapshot = await readSnapshot(runtimeEnv);
      return toolResult({
        online: isOnline(snapshot),
        receivedAt: snapshot?.receivedAt ?? null,
        logs: snapshot?.logs ?? [],
        warnings: snapshot?.warnings ?? [],
      });
    },
  );


  server.registerTool(
    "printer_preflight",
    {
      description:
        "Run a read-only printer preflight using the latest telemetry. Reports stale data, disconnected serial, missing position/endstop data, triggered endstops, implausible bed mesh values, and temperature sensor gaps. It never moves, homes, probes, or heats the printer.",
      annotations: readOnly,
    },
    async () => {
      const snapshot = await readSnapshot(runtimeEnv);
      const ageMs = snapshotAgeMs(snapshot);
      const issues: string[] = [];
      if (!snapshot || !isOnline(snapshot)) issues.push("Printer bridge is offline or telemetry is stale.");
      if (!snapshot?.position || !["x", "y", "z"].every((axis) =>
        Number.isFinite(snapshot.position?.[axis as "x" | "y" | "z"]))) {
        issues.push("Position telemetry is incomplete.");
      }
      const endstops = snapshot?.endstops ?? {};
      if (!Object.keys(endstops).length) issues.push("No endstop telemetry is available.");
      for (const [name, state] of Object.entries(endstops)) {
        if (String(state).toUpperCase() === "TRIGGERED") {
          issues.push(`Endstop ${name} reports TRIGGERED; physical state needs inspection.`);
        }
      }
      const mesh = snapshot?.bedMesh?.rows;
      if (!mesh?.length || !mesh.some((row) => row.length > 0)) {
        issues.push("No usable bed mesh is available.");
      } else {
        const values = mesh.flat();
        if (values.some((value) => !Number.isFinite(value)) ||
            values.some((value) => Math.abs(value) > 2.5)) {
          issues.push("Bed mesh contains missing or implausible values; do not trust leveling data.");
        }
      }
      for (const [label, reading] of [
        ["hotend", snapshot?.temperatures?.hotend],
        ["bed", snapshot?.temperatures?.bed],
      ] as const) {
        if (!Number.isFinite(reading?.current) || !Number.isFinite(reading?.target)) {
          issues.push(`${label} temperature telemetry is incomplete.`);
        }
      }
      return toolResult({
        passed: issues.length === 0,
        physicalActionsEnabled: false,
        ageSeconds: ageMs === null ? null : Math.round(ageMs / 1000),
        issues,
        note: "This is a telemetry preflight only, not a hardware safety certification or authorization to move, home, probe, or heat.",
      });
    },
  );

  const registerPrintControl = (
    name: string,
    description: string,
    command: "M25" | "M24" | "M524",
  ) => {
    server.registerTool(
      name,
      {
        description,
        annotations: {
          readOnlyHint: false,
          destructiveHint: command === "M524",
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () => {
        const snapshot = await readSnapshot(runtimeEnv);
        if (!isOnline(snapshot)) {
          return toolResult({ accepted: false, error: "Printer bridge is offline; no command was queued." });
        }
        const existing = await runtimeEnv.APP_KV.get("printer:command", "json") as
          { id?: string; command?: string } | null;
        if (existing) {
          return toolResult({ accepted: false, error: "Another printer action is already waiting for the bridge.", pending: existing.command ?? "unknown" });
        }
        const action = { id: crypto.randomUUID(), command, queuedAt: new Date().toISOString() };
        await runtimeEnv.APP_KV.put("printer:command", JSON.stringify(action), { expirationTtl: 30 });
        return toolResult({ accepted: true, command, message: "Action queued for the connected Windows bridge. Check printer_recent_logs for the printer response." });
      },
    );
  };

  registerPrintControl(
    "printer_pause",
    "Pause the active print job using Marlin M25. Only queues a pause action; it does not move axes or change temperatures.",
    "M25",
  );
  registerPrintControl(
    "printer_resume",
    "Resume a paused print job using Marlin M24. Only queues a resume action; it does not move axes or change temperatures.",
    "M24",
  );
  registerPrintControl(
    "printer_cancel",
    "Cancel the active print job using Marlin M524. This is destructive and cannot be undone; use only when the user explicitly asks to cancel the print.",
    "M524",
  );

  return server;
}


async function handleBridgeCommand(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  const command = await env.APP_KV.get("printer:command", "json") as
    { id?: string; command?: string; queuedAt?: string } | null;
  if (!command) return json({ command: null });
  await env.APP_KV.delete("printer:command");
  if (!["M25", "M24", "M524"].includes(command.command ?? "")) {
    return json({ command: null, error: "Blocked unsupported command" }, 400);
  }
  return json(command);
}

async function handleBridgeSnapshot(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (declaredLength > 65_536) return json({ error: "Snapshot is too large" }, 413);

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

  const candidate = parsed as Record<string, unknown>;
  if (
    typeof candidate.connection !== "object" ||
    candidate.connection === null ||
    typeof (candidate.connection as Record<string, unknown>).connected !== "boolean"
  ) {
    return json({ error: "Snapshot is missing connection status" }, 400);
  }

  const snapshot = parsed as PrinterSnapshot;
  snapshot.receivedAt = new Date().toISOString();
  await env.APP_KV.put(SNAPSHOT_KEY, JSON.stringify(snapshot), {
    expirationTtl: 60,
  });

  return json({ accepted: true, receivedAt: snapshot.receivedAt });
}

const mcpHandler = createMcpHandler(createServer);

const appHandler: ExportedHandler<Env> = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/health") {
      const snapshot = await readSnapshot(env);
      const ageMs = snapshotAgeMs(snapshot);
      return json({
        service: "CircuitPrint Bridge",
        version: "0.3.0",
        connected: isOnline(snapshot),
        lastSeen: snapshot?.receivedAt ?? null,
        ageSeconds: ageMs === null ? null : Math.round(ageMs / 1000),
        mcpEndpoint: "/mcp",
        auth: "none",
      });
    }

    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }

    if (url.pathname === "/bridge/command") {
      return handleBridgeCommand(request, env);
    }

    if (url.pathname === "/bridge/snapshot") {
      return handleBridgeSnapshot(request, env);
    }

    return json({ error: "Not found" }, 404);
  },
};

export default appHandler;
