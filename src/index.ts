import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { DurableObject, env as bindings } from "cloudflare:workers";
import { z } from "zod";

interface Env {
  PRINTER_HUB: DurableObjectNamespace<PrinterHub>;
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
  motion?: {
    armed?: boolean;
    homed?: boolean | null;
    homingStatus?: "verified" | "verification_expired" | "unknown_after_connection";
    busy?: boolean;
    probeDetected?: boolean;
    emergencyParser?: boolean;
    limits?: Record<string, number>;
    lastJob?: Record<string, unknown> | null;
    lastProbe?: Record<string, unknown> | null;
  };
}

interface Command {
  command: "M25" | "M24" | "M524" | "MOTION" | "STOP";
  id: string;
  action?: string;
  params?: Record<string, unknown>;
  expiresAt: number;
}

const COMMAND_TTL_MS = 15_000;

export class PrinterHub extends DurableObject {
  async putSnapshot(snapshot: PrinterSnapshot): Promise<void> {
    await this.ctx.storage.put("snapshot", snapshot);
  }

  async getSnapshot(): Promise<PrinterSnapshot | null> {
    return (await this.ctx.storage.get<PrinterSnapshot>("snapshot")) ?? null;
  }

  async queue(command: Omit<Command, "id" | "expiresAt">): Promise<{ id: string } | null> {
    const slot = command.command === "STOP" ? "stop" : "command";
    const existing = await this.ctx.storage.get<Command>(slot);
    if (slot === "command" && existing && existing.expiresAt > Date.now()) return null;
    const id = crypto.randomUUID();
    if (slot === "stop") await this.ctx.storage.delete("command");
    await this.ctx.storage.put(slot, { ...command, id, expiresAt: Date.now() + COMMAND_TTL_MS });
    return { id };
  }

  async take(motionReady: boolean, busy: boolean): Promise<Command | null> {
    for (const slot of ["stop", "command"]) {
      const command = await this.ctx.storage.get<Command>(slot);
      if (!command) continue;
      if (command.command === "MOTION" && !motionReady) {
        if (busy) continue;
        await this.ctx.storage.delete(slot);
        continue;
      }
      await this.ctx.storage.delete(slot);
      if (command.expiresAt > Date.now()) return command;
    }
    return null;
  }
}

function hub(env: Env) {
  return env.PRINTER_HUB.getByName("main");
}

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
  const snapshot = (await hub(env).getSnapshot()) as PrinterSnapshot | null;
  const age = snapshotAgeMs(snapshot);
  return age !== null && age < 60_000 ? snapshot : null;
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

function preflightIssues(snapshot: PrinterSnapshot | null, action?: string): string[] {
  const probeChecksZ = Boolean(snapshot?.motion?.probeDetected) &&
    (action === "home" || snapshot?.motion?.homingStatus === "verified");
  const meshRequired = action !== "home" && action !== "probe_point" && action !== "probe_mesh";
  const issues: string[] = [];
  if (!snapshot || !isOnline(snapshot)) issues.push("Printer bridge is offline or telemetry is stale.");
  if (!snapshot?.position || !["x", "y", "z"].every((axis) =>
    Number.isFinite(snapshot.position?.[axis as "x" | "y" | "z"]))) {
    issues.push("Position telemetry is incomplete.");
  }
  const endstops = snapshot?.endstops ?? {};
  if (!Object.keys(endstops).length) issues.push("No endstop telemetry is available.");
  for (const [name, state] of Object.entries(endstops)) {
    if (String(state).toUpperCase() === "TRIGGERED" && !(name === "z_min" && probeChecksZ)) {
      issues.push(`Endstop ${name} reports TRIGGERED; physical state needs inspection.`);
    }
  }
  const mesh = snapshot?.bedMesh?.rows;
  if (!meshRequired) {
  } else if (!mesh?.length || !mesh.some((row) => row.length > 0)) {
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
  return issues;
}

interface AdhesionMeshStats {
  rows: number;
  columns: number;
  min: number;
  max: number;
  range: number;
  firstLastRowDelta: number | null;
  firstLastColumnDelta: number | null;
}

function roundMm(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function analyzeBedMesh(mesh: number[][] | undefined): AdhesionMeshStats | null {
  if (!Array.isArray(mesh) || !mesh.length) return null;
  const rows = mesh
    .filter((row) => Array.isArray(row))
    .map((row) => row.filter((value) => typeof value === "number" && Number.isFinite(value)));
  const values = rows.flat();
  if (!values.length) return null;
  const rowMeans = rows
    .filter((row) => row.length)
    .map((row) => row.reduce((sum, value) => sum + value, 0) / row.length);
  const columnCount = Math.max(...rows.map((row) => row.length));
  const columnMeans: number[] = [];
  for (let column = 0; column < columnCount; column++) {
    const cells = rows
      .map((row) => row[column])
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    if (cells.length) {
      columnMeans.push(cells.reduce((sum, value) => sum + value, 0) / cells.length);
    }
  }
  const min = Math.min(...values);
  const max = Math.max(...values);
  return {
    rows: rows.length,
    columns: columnCount,
    min: roundMm(min),
    max: roundMm(max),
    range: roundMm(max - min),
    firstLastRowDelta: rowMeans.length >= 2 ? roundMm(rowMeans[rowMeans.length - 1] - rowMeans[0]) : null,
    firstLastColumnDelta: columnMeans.length >= 2 ? roundMm(columnMeans[columnMeans.length - 1] - columnMeans[0]) : null,
  };
}

function extractZOffsetMm(snapshot: PrinterSnapshot | null): number | null {
  const matches = [
    ...Object.values(snapshot?.firmware?.settings ?? {}).map(String),
    ...(snapshot?.logs ?? []),
  ];
  for (const line of matches) {
    const match = line.match(/\bM851\s+Z\s*([-+]?\d+(?:\.\d+)?)/i);
    if (match) return Number(match[1]);
  }
  return null;
}

function createServer(): McpServer {
  const server = new McpServer({
    name: "CircuitPrint Bridge",
    version: "0.4.0",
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
      const issues = preflightIssues(snapshot);
      return toolResult({
        passed: issues.length === 0,
        motionArmed: Boolean(snapshot?.motion?.armed) && issues.length === 0,
        bridgeMotionArmed: Boolean(snapshot?.motion?.armed),
        ageSeconds: ageMs === null ? null : Math.round(ageMs / 1000),
        issues,
        note: "This is a telemetry preflight only, not a hardware safety certification or authorization to move, home, probe, or heat.",
      });
    },
  );

  server.registerTool(
    "printer_adhesion_diagnostics",
    {
      description:
        "Read-only first-layer adhesion diagnostics from the latest telemetry: bed mesh spread and tilt, leveling-enabled state, Z probe offset when reported, bed and hotend temperatures, and preflight issues, with suggested checks. It never moves, homes, probes, heats, or writes EEPROM.",
      annotations: readOnly,
    },
    async () => {
      const snapshot = await readSnapshot(runtimeEnv);
      const ageMs = snapshotAgeMs(snapshot);
      const levelingEnabled =
        snapshot?.levelingEnabled ?? snapshot?.bedMesh?.levelingEnabled ?? null;
      const meshStats = analyzeBedMesh(snapshot?.bedMesh?.rows);
      const zOffsetMm = extractZOffsetMm(snapshot);
      const hotend = snapshot?.temperatures?.hotend;
      const bed = snapshot?.temperatures?.bed;
      const findings: Array<{
        severity: "critical" | "warning" | "info";
        code: string;
        message: string;
        suggestion?: string;
      }> = [];

      for (const issue of preflightIssues(snapshot)) {
        findings.push({ severity: "critical", code: "preflight", message: issue });
      }

      if (snapshot?.bedMesh && levelingEnabled === false) {
        findings.push({
          severity: "critical",
          code: "leveling_disabled",
          message: "A bed mesh is present but bed leveling is OFF (M420 S0).",
          suggestion: "Enable leveling (M420 S1) or run a fresh mesh probe (G29) before printing.",
        });
      }
      if (meshStats) {
        if (meshStats.range > 0.5) {
          findings.push({
            severity: "warning",
            code: "bed_mesh_spread",
            message: `Bed mesh spans ${meshStats.range.toFixed(2)} mm (${meshStats.min.toFixed(2)} to ${meshStats.max.toFixed(2)} mm), which is too much for a reliable first layer.`,
            suggestion: "Tram the bed mechanically with its leveling screws until the mesh range is under about 0.3 mm, then re-probe.",
          });
        } else if (meshStats.range > 0.3) {
          findings.push({
            severity: "warning",
            code: "bed_mesh_spread",
            message: `Bed mesh spans ${meshStats.range.toFixed(2)} mm (${meshStats.min.toFixed(2)} to ${meshStats.max.toFixed(2)} mm).`,
            suggestion: "Level the bed mechanically and re-probe to improve first-layer consistency.",
          });
        }
        if (meshStats.firstLastRowDelta !== null && Math.abs(meshStats.firstLastRowDelta) > 0.5) {
          findings.push({
            severity: "warning",
            code: "bed_mesh_tilt_y",
            message: `Bed tilts ${Math.abs(meshStats.firstLastRowDelta).toFixed(2)} mm from the first mesh row to the last (front-to-back).`,
            suggestion: "Adjust the front/back bed leveling screws, then re-probe.",
          });
        }
        if (meshStats.firstLastColumnDelta !== null && Math.abs(meshStats.firstLastColumnDelta) > 0.5) {
          findings.push({
            severity: "warning",
            code: "bed_mesh_tilt_x",
            message: `Bed tilts ${Math.abs(meshStats.firstLastColumnDelta).toFixed(2)} mm from the first mesh column to the last (left-to-right).`,
            suggestion: "Adjust the left/right bed leveling screws, then re-probe.",
          });
        }
      }
      if (zOffsetMm !== null && Math.abs(zOffsetMm) > 5) {
        findings.push({
          severity: "warning",
          code: "z_offset_implausible",
          message: `Reported Z probe offset M851 Z${zOffsetMm} looks implausible.`,
          suggestion: "Verify the probe trigger height and Z offset before printing.",
        });
      }
      if (typeof bed?.target === "number" && bed.target === 0) {
        findings.push({
          severity: "info",
          code: "bed_heater_off",
          message: "Bed heater target is 0°C in the latest snapshot, so current data cannot confirm what bed temperature the failed print used.",
          suggestion: "Confirm the slicer heats the bed: PLA typically 55-65°C, PETG typically 75-85°C (follow the filament maker's range).",
        });
      }
      if (typeof hotend?.target === "number" && hotend.target === 0) {
        findings.push({
          severity: "info",
          code: "hotend_heater_off",
          message: "Hotend target is 0°C in the latest snapshot; print-time temperatures are not captured.",
        });
      }
      findings.push({
        severity: "info",
        code: "not_in_telemetry",
        message: "Telemetry cannot inspect filament type, bed surface cleanliness, first-layer speed/height, part cooling, or flow settings.",
        suggestion: "Check those in the slicer and clean the build plate (warm water and dish soap or IPA) if mechanical checks pass.",
      });

      return toolResult({
        online: isOnline(snapshot),
        ageSeconds: ageMs === null ? null : Math.round(ageMs / 1000),
        levelingEnabled,
        bedMesh: snapshot?.bedMesh ?? null,
        meshStats,
        zOffsetMm,
        temperatures: { hotend: hotend ?? null, bed: bed ?? null },
        findings,
        note: "Read-only telemetry analysis, not a hardware safety certification or print authorization.",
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
        const queued = await hub(runtimeEnv).queue({ command });
        if (!queued) {
          return toolResult({ accepted: false, error: "Another printer action is already waiting for the bridge." });
        }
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

  registerMotionTools(server);

  return server;
}

function registerMotionTools(server: McpServer): void {
  const physical = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  };
  const bedClear = z.literal(true).describe("Set only after the user confirmed in this conversation that the bed is clear.");

  const queueMotion = async (action: string, params: Record<string, unknown>) => {
    const snapshot = await readSnapshot(runtimeEnv);
    if (!isOnline(snapshot)) return toolResult({ accepted: false, error: "Printer bridge is offline." });
    const issues = preflightIssues(snapshot, action);
    if (issues.length) return toolResult({ accepted: false, error: "Preflight failed; no motion command was queued.", issues });
    if (!snapshot?.motion?.armed) return toolResult({ accepted: false, error: "Motion is not armed on the bridge." });
    if (snapshot.motion.homingStatus !== "verified" && action !== "home") return toolResult({ accepted: false, error: "Homing is not verified; only a separately reviewed homing workflow could proceed." });
    if (snapshot.motion.busy) return toolResult({ accepted: false, error: "A motion job is already running." });
    const queued = await hub(runtimeEnv).queue({ command: "MOTION", action, params });
    if (!queued) return toolResult({ accepted: false, error: "Another printer action is already waiting for the bridge." });
    return toolResult({
      accepted: true,
      jobId: queued.id,
      message: "Queued, not finished. Poll printer_motion_status until lastJob.id matches jobId before doing anything else.",
    });
  };

  server.registerTool(
    "printer_motion_status",
    {
      description: "Read whether remote motion is armed, homed, or busy, plus the limits, position, last job result, and last probe result. Call this before and after every motion tool.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const snapshot = await readSnapshot(runtimeEnv);
      return toolResult({
        online: isOnline(snapshot),
        position: snapshot?.position ?? null,
        motion: snapshot?.motion ?? null,
      });
    },
  );

  server.registerTool(
    "printer_home",
    {
      description: "Home all axes with G28. Physically moves the printer. Ask the user to confirm the bed is clear first.",
      inputSchema: z.object({ bedClear }),
      annotations: physical,
    },
    async (params) => queueMotion("home", params),
  );

  server.registerTool(
    "printer_move",
    {
      description: "Move the nozzle to absolute coordinates in mm. Requires homing. Each axis may change by at most 50 mm per call and Z cannot go below 5 mm. Never extrudes. Move Z up in its own call before travelling over anything.",
      inputSchema: z.object({
        x: z.number().min(0).optional(),
        y: z.number().min(0).optional(),
        z: z.number().min(5).optional(),
      }),
      annotations: physical,
    },
    async (params) => queueMotion("move", params),
  );

  server.registerTool(
    "printer_probe_point",
    {
      description: "Probe the bed height at one point with G30. Requires homing and a bed probe. Ask the user to confirm the bed is clear first.",
      inputSchema: z.object({ x: z.number(), y: z.number(), bedClear }),
      annotations: physical,
    },
    async (params) => queueMotion("probe_point", params),
  );

  server.registerTool(
    "printer_probe_mesh",
    {
      description: "Probe a new bed mesh with G29. Replaces the mesh in RAM and is not saved to EEPROM. Requires homing and a bed probe. Ask the user to confirm the bed is clear first.",
      inputSchema: z.object({ bedClear }),
      annotations: physical,
    },
    async (params) => queueMotion("probe_mesh", params),
  );

  server.registerTool(
    "printer_stop",
    {
      description: "Stop a running remote motion job with M410 and drop queued steps. Does nothing to SD prints; use printer_cancel for those. Without Marlin EMERGENCY_PARSER the move already running finishes first. Not a substitute for the power switch.",
      annotations: physical,
    },
    async () => {
      await hub(runtimeEnv).queue({ command: "STOP" });
      return toolResult({ accepted: true, message: "Stop queued. If a motion job was running, the printer must be homed again." });
    },
  );
}


async function handleBridgeCommand(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  const query = new URL(request.url).searchParams;
  const motionReady = query.get("ready") === "1";
  const command = await hub(env).take(motionReady, query.get("busy") === "1");
  return json(command ?? { command: null });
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
  await hub(env).putSnapshot(snapshot);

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
        version: "0.4.0",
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
