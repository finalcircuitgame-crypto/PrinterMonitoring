import {
  AuthorizationError,
  OAuthProvider,
  insufficientScope,
  authorizationErrorRedirect,
} from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env as bindings } from "cloudflare:workers";

interface Env {
  OAUTH_KV: KVNamespace;
  PRINTER_STATUS: KVNamespace;
  BRIDGE_TOKEN: string;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  GITHUB_REDIRECT_URI: string;
  GITHUB_OWNER_LOGIN: string;
  ISSUER: string;
  MCP_RESOURCE: string;
  OAUTH_PROVIDER: any;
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

const SNAPSHOT_KEY = "latest";
const ONLINE_WINDOW_MS = 20_000;
const SUPPORTED_SCOPES = ["mcp:read", "offline_access"];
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

function text(message: string, status = 400, headers?: Headers): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("content-type", "text/plain; charset=utf-8");
  responseHeaders.set("cache-control", "no-store");
  return new Response(message, { status, headers: responseHeaders });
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

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (character) =>
    `&#${character.charCodeAt(0)};`,
  );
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
    version: "0.2.0",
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

  return server;
}

function consentPage(
  details: {
    clientName?: string;
    clientDomain?: string | null;
    redirectHost?: string;
    redirectIsLoopback?: boolean;
    scope?: string[];
  },
  handle: string,
): string {
  const clientName = escapeHtml(details.clientName || "Unknown MCP client");
  const clientDomain = details.clientDomain
    ? `Verified client domain: <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This client did not provide a verified domain.";
  const redirectHost = escapeHtml(details.redirectHost || "Unknown destination");
  const scopes = (details.scope ?? [])
    .filter((scope) => SUPPORTED_SCOPES.includes(scope))
    .map(
      (scope) =>
        `<label class="scope"><input type="checkbox" name="scope" value="${escapeHtml(scope)}" checked> ${escapeHtml(scope)}</label>`,
    )
    .join("");
  const loopbackWarning = details.redirectIsLoopback
    ? '<p class="warning">The redirect destination is on this computer. Continue only if you just started this sign-in from an app you trust.</p>'
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Authorize CircuitPrint Bridge</title>
<style>
:root{color-scheme:dark;font-family:Inter,ui-sans-serif,system-ui,sans-serif;background:#0b1018;color:#eef3fb}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px}
main{width:min(100%,520px);background:#151d2a;border:1px solid #2a3749;border-radius:18px;padding:28px;box-shadow:0 24px 80px #0008}
.eyebrow{color:#92a5bf;font-size:12px;letter-spacing:.12em;text-transform:uppercase}
h1{font-size:25px;margin:12px 0}p{line-height:1.6;color:#bfccdc}
.card{padding:14px;border-radius:12px;background:#0d1520;border:1px solid #26374b;margin:16px 0}
.scope{display:block;margin:12px 0;color:#e4edf8}.scope input{margin-right:10px;accent-color:#70aaff}
.warning{padding:12px;border-radius:10px;background:#432f13;color:#ffe0a3}
.actions{display:flex;gap:10px;justify-content:flex-end;margin-top:24px}
button{border:0;border-radius:10px;padding:11px 16px;font-weight:650;cursor:pointer}
.allow{background:#8fc1ff;color:#07111d}.deny{background:#293548;color:#edf3fc}
small{color:#8495aa}
</style>
</head>
<body>
<main>
<div class="eyebrow">CircuitPrint Bridge · secure authorization</div>
<h1>Allow ${clientName} to access your printer?</h1>
<p>${clientDomain}</p>
<div class="card">
<p><strong>Access tokens will be sent to:</strong><br>${redirectHost}</p>
${loopbackWarning}
<p><strong>Requested permissions</strong></p>
${scopes || "<small>No supported read permissions were requested.</small>"}
</div>
<p>This grants read-only access to printer temperatures, position, endstop state, bed mesh, firmware settings, and recent serial logs. It cannot move or heat the printer.</p>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
<div class="actions">
<button class="deny" name="decision" value="deny" type="submit">Deny</button>
<button class="allow" name="decision" value="approve" type="submit">Allow access</button>
</div>
</form>
</main>
</body>
</html>`;
}

function htmlResponse(html: string, headers?: Headers): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("content-type", "text/html; charset=utf-8");
  responseHeaders.set("cache-control", "no-store");
  responseHeaders.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  responseHeaders.set("x-content-type-options", "nosniff");
  responseHeaders.set("referrer-policy", "no-referrer");
  return new Response(html, { status: 200, headers: responseHeaders });
}

function oauthFailure(error: unknown): Response {
  if (error instanceof AuthorizationError) {
    if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
    return text(error.description, 400);
  }
  return text("Authorization could not be completed. Return to ChatGPT and try connecting again.", 400);
}

async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;

  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      return htmlResponse(consentPage(details, consent.handle), consent.headers);
    }

    if (request.method === "POST") {
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");
      if (!handle || handle.length > 512) return text("Authorization form expired. Start again from ChatGPT.", 400);

      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }

      if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.GITHUB_REDIRECT_URI) {
        return text("GitHub OAuth is not configured yet. Set the GitHub OAuth App client ID, client secret, and callback URL.", 503);
      }

      const approved = await oauth.approveConsent(request, handle, {
        scope: form.getAll("scope").map(String),
      });

      const { state, headers } = await oauth.beginUpstream(approved.request, {
        data: { requestedAt: Date.now() },
        headers: approved.headers,
      });

      const githubUrl = new URL("https://github.com/login/oauth/authorize");
      githubUrl.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
      githubUrl.searchParams.set("redirect_uri", env.GITHUB_REDIRECT_URI);
      githubUrl.searchParams.set("scope", "read:user");
      githubUrl.searchParams.set("state", state);
      githubUrl.searchParams.set("allow_signup", "false");

      headers.set("Location", githubUrl.toString());
      return new Response(null, { status: 302, headers });
    }

    return text("Method not allowed.", 405);
  } catch (error) {
    return oauthFailure(error);
  }
}

async function handleGitHubCallback(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;

  let resumed: any;
  try {
    resumed = await oauth.finishUpstream(request);
  } catch (error) {
    return oauthFailure(error);
  }

  const query = new URL(request.url).searchParams;
  if (query.has("error")) {
    resumed.headers.set("Location", authorizationErrorRedirect(resumed.request, "access_denied"));
    return new Response(null, { status: 302, headers: resumed.headers });
  }

  const code = query.get("code");
  if (!code) {
    resumed.headers.set("Location", authorizationErrorRedirect(resumed.request, "access_denied"));
    return new Response(null, { status: 302, headers: resumed.headers });
  }

  try {
    const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": "CircuitPrint-Bridge/0.2.0",
      },
      body: JSON.stringify({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: env.GITHUB_REDIRECT_URI,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!tokenResponse.ok) {
      resumed.headers.set("Location", authorizationErrorRedirect(resumed.request, "access_denied"));
      return new Response(null, { status: 302, headers: resumed.headers });
    }

    const tokenData = (await tokenResponse.json()) as {
      access_token?: string;
      error?: string;
    };
    if (!tokenData.access_token) {
      resumed.headers.set("Location", authorizationErrorRedirect(resumed.request, "access_denied"));
      return new Response(null, { status: 302, headers: resumed.headers });
    }

    const userResponse = await fetch("https://api.github.com/user", {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${tokenData.access_token}`,
        "user-agent": "CircuitPrint-Bridge/0.2.0",
        "x-github-api-version": "2022-11-28",
      },
      signal: AbortSignal.timeout(10_000),
    });

    if (!userResponse.ok) {
      resumed.headers.set("Location", authorizationErrorRedirect(resumed.request, "access_denied"));
      return new Response(null, { status: 302, headers: resumed.headers });
    }

    const githubUser = (await userResponse.json()) as { id?: number; login?: string };
    const ownerLogin = env.GITHUB_OWNER_LOGIN.trim().toLowerCase();
    if (
      !githubUser.id ||
      !githubUser.login ||
      !ownerLogin ||
      githubUser.login.toLowerCase() !== ownerLogin
    ) {
      resumed.headers.set("Location", authorizationErrorRedirect(resumed.request, "access_denied"));
      return new Response(null, { status: 302, headers: resumed.headers });
    }

    const grantedScopes = resumed.request.scope.filter((scope: string) =>
      SUPPORTED_SCOPES.includes(scope),
    );
    const { redirectTo } = await oauth.completeAuthorization({
      request: resumed.request,
      userId: String(githubUser.id),
      metadata: { githubLogin: githubUser.login },
      scope: grantedScopes,
      props: { githubLogin: githubUser.login },
    });

    resumed.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: resumed.headers });
  } catch (error) {
    console.error("GitHub OAuth callback failed:", error instanceof Error ? error.message : "Unknown error");
    resumed.headers.set("Location", authorizationErrorRedirect(resumed.request, "server_error"));
    return new Response(null, { status: 302, headers: resumed.headers });
  }
}

async function handleBridgeSnapshot(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!hasBearer(request, env.BRIDGE_TOKEN)) {
    return json({ error: "Unauthorized bridge" }, 401);
  }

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

  const snapshot = parsed as PrinterSnapshot;
  snapshot.receivedAt = new Date().toISOString();
  await env.PRINTER_STATUS.put(SNAPSHOT_KEY, JSON.stringify(snapshot), {
    expirationTtl: 60,
  });

  return json({ accepted: true, receivedAt: snapshot.receivedAt });
}

const mcpHandler = createMcpHandler(createServer);

const appHandler: ExportedHandler<Env> = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/health") {
      const snapshot = await readSnapshot(env);
      const ageMs = snapshotAgeMs(snapshot);
      return json({
        service: "CircuitPrint Bridge",
        version: "0.2.0",
        connected: isOnline(snapshot),
        lastSeen: snapshot?.receivedAt ?? null,
        ageSeconds: ageMs === null ? null : Math.round(ageMs / 1000),
        mcpEndpoint: "/mcp",
        auth: "OAuth 2.1",
      });
    }

    if (url.pathname === "/bridge/snapshot") {
      return handleBridgeSnapshot(request, env);
    }

    if (url.pathname === "/authorize") {
      return handleAuthorize(request, env);
    }

    if (url.pathname === "/callback") {
      if (request.method !== "GET") return text("Method not allowed.", 405);
      return handleGitHubCallback(request, env);
    }

    return json({ error: "Not found" }, 404);
  },
};

const provider = new OAuthProvider<Env>({
  apiRoute: "/mcp",
  apiHandler: {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const auth = (ctx as ExecutionContext & { auth?: { scope: string[] } }).auth;
      if (!auth) return new Response("Unauthorized", { status: 401 });
      if (!auth.scope.includes("mcp:read")) {
        return insufficientScope(auth as never, ["mcp:read"]);
      }
      return mcpHandler(request, env, ctx);
    },
  },
  defaultHandler: appHandler,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  scopesSupported: SUPPORTED_SCOPES,
  requiredScopes: ["mcp:read"],
  clientIdMetadataDocumentEnabled: true,
  resourceMetadata: {
    resource: runtimeEnv.MCP_RESOURCE,
    authorization_servers: [runtimeEnv.ISSUER],
    resource_name: "CircuitPrint Bridge",
  },
});

export default provider;
