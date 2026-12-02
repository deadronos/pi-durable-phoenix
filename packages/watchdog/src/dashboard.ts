import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pipeline } from "node:stream";
import { gzipSync } from "node:zlib";
import { createAgentControlProxy } from "./agent-control-proxy.ts";
import {
  createWatchdogSqliteBackup,
  listWatchdogBackups,
  readWatchdogAudit,
  resolveBackupDownloadPath,
} from "./audit-backups.ts";
import { renderDashboardHtml } from "./dashboard-ui.ts";
import { createDesktopSocketProxy, handleDesktopStatic } from "./desktop-proxy.ts";
import {
  clearOpenCodeAuth,
  getOpenCodeAuthStatus,
  type OpenCodeAuthStatus,
  saveOpenCodeAuth,
  startOpenCodeAuthCli,
} from "./opencode-auth.ts";
import { acceptsGzip, etagMatches } from "./http-cache.ts";
import { createSseWriter, type SseWriter } from "./sse-writer.ts";
import { readJsonIfExists, writeJsonAtomic } from "./state.ts";
import type { WatchdogEvent, WatchdogSupervisor } from "./watchdog.ts";

export interface DashboardOptions {
  host?: string;
  port?: number;
  authToken?: string;
  allowedHosts?: string[];
  maxSseClients?: number;
}

export interface DashboardServer {
  readonly server: Server;
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
}

function parseHostHeader(hostHeader: string): string | undefined {
  const trimmed = hostHeader.trim();
  if (!trimmed) return undefined;
  try {
    // Handle bare IPv6 literals (e.g. "::1") as well as bracketed "[::1]:3030" and IPv4/hostnames
    const normalized =
      trimmed.includes(":") && !trimmed.startsWith("[") && trimmed.split(":").length > 2
        ? `[${trimmed}]`
        : trimmed;
    return new URL(`http://${normalized}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function isTailscaleIp(hostname: string): boolean {
  // Tailscale CGNAT IPv4 range: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  const ipv4Match = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (ipv4Match) {
    const b = Number.parseInt(ipv4Match[1]!, 10);
    const c = Number.parseInt(ipv4Match[2]!, 10);
    const d = Number.parseInt(ipv4Match[3]!, 10);
    return b >= 64 && b <= 127 && c <= 255 && d <= 255;
  }
  // Tailscale IPv6 ULA prefix: fd7a:115c:a1e0::/48
  const bareV6 = hostname.replace(/^\[|\]$/g, "");
  return bareV6.startsWith("fd7a:115c:a1e0:");
}

export function isAllowedHost(
  hostHeader: string | undefined,
  extraAllowed: readonly string[],
): boolean {
  if (!hostHeader) return false;
  const hostname = parseHostHeader(hostHeader);
  if (!hostname) return false;
  if (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1" ||
    hostname === "pi-phoenix" ||
    hostname === "phoenix" ||
    hostname.endsWith(".ts.net") ||
    isTailscaleIp(hostname)
  ) {
    return true;
  }
  return extraAllowed.some((allowed) => {
    const normalized = allowed.trim().toLowerCase();
    return normalized === "*" || normalized === hostname;
  });
}

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isAuthorized(req: IncomingMessage, url: URL, expectedToken: string | undefined): boolean {
  if (!expectedToken) return true;
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    const provided = authHeader.slice("Bearer ".length).trim();
    if (tokensEqual(provided, expectedToken)) return true;
  }
  const queryToken = url.searchParams.get("token");
  if (queryToken !== null && tokensEqual(queryToken, expectedToken)) {
    return true;
  }
  return false;
}

function isSameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host;
  if (!host) return false;
  try {
    const originUrl = new URL(origin);
    return originUrl.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Baseline response headers (#107). The dashboard has no auth by default, so it must not be
 * framable, must not leak its URL through `Referer`, and must not let a browser re-sniff a
 * `text/plain` response as script.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  // The shell and the noVNC client ship inline styles/scripts; there is no build step to hash them.
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("content-security-policy", CONTENT_SECURITY_POLICY);
}

/** `new URL(req.url, base)` throws on garbage; a bad request line is a 400, not a crash. */
function requestUrl(req: IncomingMessage): URL | undefined {
  try {
    return new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  } catch {
    return undefined;
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(payload);
}

/**
 * Map a rejected request promise onto a status code. A malformed percent-encoding in the path is a
 * `URIError` (400), an oversized body is 413, and everything else is a genuine 500 — all of them
 * answered instead of crashing the supervisor.
 */
function failRequest(res: ServerResponse, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const status = error instanceof URIError ? 400 : message === "Request body too large" ? 413 : 500;
  if (res.headersSent || res.writableEnded) {
    res.destroy();
    return;
  }
  if (status === 500) {
    // The dashboard has no auth by default, so an unauthenticated caller must not get a stack-ish
    // message back; the detail is worth keeping in the log (#107 review).
    console.error("[watchdog] dashboard request failed:", message);
    sendJson(res, 500, { error: "Internal server error" });
    return;
  }
  // 400/413 messages are our own constants, never user input.
  sendJson(res, status, { error: message });
}

/**
 * What a clear actually achieved, for the watchdog log (#140 P2-4). The old line said "provider is
 * now unconfigured" for a store-only change, which the running agent does not honour until restart.
 */
function describeClearOutcome(status: OpenCodeAuthStatus): string {
  const store = status.storeConfigured
    ? "dashboard store still configured"
    : "dashboard store empty";
  const effective = status.configured
    ? `${status.source ?? "unknown store"} ${status.fingerprint ?? "no fingerprint"}`
    : "no store holds a key";
  return `${store}; in force now: ${effective}`;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 64 * 1024) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function validateDashboardConfigPayload(cfg: unknown): string | undefined {
  if (!isPlainObject(cfg)) return "Config must be a JSON object.";
  if (cfg.version !== 1) return "Config version must be 1.";
  if (
    !isPlainObject(cfg.model) ||
    typeof cfg.model.provider !== "string" ||
    typeof cfg.model.modelId !== "string"
  ) {
    return "Config must include model.provider and model.modelId strings.";
  }
  if (
    !isPlainObject(cfg.harness) ||
    !isPlainObject(cfg.tools) ||
    !isPlainObject(cfg.roles) ||
    !isPlainObject(cfg.personas)
  ) {
    return "Config must include harness, tools, roles, and personas objects.";
  }
  if (!isPlainObject(cfg.roles.users)) {
    return "Config roles.users must be an object.";
  }
  // #146 review P2-1: the write path must not be looser than the read path. The agent rejects the
  // *whole* file on a value its schema refuses (`phoenix-config.ts`), so an editor that accepted
  // `showThinking: "sometimes"` would store a config that silently reverts every other setting.
  // The watchdog cannot import core (`builtin-imports.test.ts`), so the two closed rules are
  // duplicated here on purpose — keep them in step with `packages/core/src/phoenix-config.ts`.
  const thinking = (cfg.telegram as Record<string, unknown> | undefined)?.showThinking;
  if (thinking !== undefined && !["off", "live", "final"].includes(String(thinking))) {
    return 'Config telegram.showThinking must be "off", "live" or "final".';
  }
  const loopGuard = (cfg.tools as Record<string, unknown>).loopGuard;
  if (isPlainObject(loopGuard)) {
    const soft = loopGuard.softAfter;
    const hard = loopGuard.hardAfter;
    if (typeof soft === "number" && typeof hard === "number" && hard < soft) {
      return "Config tools.loopGuard.hardAfter must be greater than or equal to softAfter.";
    }
  }
  return undefined;
}

export function createDashboardServer(
  supervisor: WatchdogSupervisor,
  options: DashboardOptions = {},
): DashboardServer {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3030;
  const authToken =
    options.authToken !== undefined
      ? options.authToken.trim() || undefined
      : process.env.PHOENIX_DASHBOARD_TOKEN?.trim() || undefined;
  const allowedHosts =
    options.allowedHosts ??
    process.env.PHOENIX_DASHBOARD_ALLOWED_HOSTS?.split(",")
      .map((h) => h.trim())
      .filter(Boolean) ??
    [];
  const maxSseClients = options.maxSseClients ?? 25;
  const html = renderDashboardHtml();
  // The shell is ~160 KB of mostly unchanged markup and script (~33 KB gzipped, measured on the PR
  // that added this); it is identical for a given process, so it gets an ETag and, for browsers that
  // ask, one gzip copy computed lazily (#118). The validator is **weak** (`W/"…"`): it is computed
  // over the uncompressed bytes so the two encodings do not create two cache entries, and a strong
  // validator is supposed to identify the octets — which identity and gzip are not (#139 review).
  const htmlBody = Buffer.from(html, "utf8");
  const htmlEtag = `W/"${createHash("sha256").update(htmlBody).digest("base64url").slice(0, 27)}"`;
  let htmlGzip: Buffer | undefined;
  const sseClients = new Set<ServerResponse>();
  // `droppedEvents` only means something if someone reads it: `/api/status` reports what backpressure
  // actually dropped, live writers plus the totals of the ones that already closed (#139 review).
  const sseWriters = new Set<SseWriter>();
  let sseDroppedOnClose = 0;
  const sseDroppedEvents = (): number => {
    let total = sseDroppedOnClose;
    for (const writer of sseWriters) total += writer.droppedEvents;
    return total;
  };
  const controlProxy = createAgentControlProxy(supervisor.paths.dataDir, maxSseClients, sendJson);
  // noVNC on the dashboard (#89): the desktop is raw RFB, which no browser can open directly.
  const desktopProxy = createDesktopSocketProxy({ dataDir: supervisor.paths.dataDir });

  const server = createServer((req, res) => {
    // A rejected promise here used to take the whole Watchdog down (Node treats an unhandled
    // rejection as fatal), so every request path is funnelled through one handler (#107).
    void handleRequest(req, res).catch((error: unknown) => {
      failRequest(res, error);
    });
  });
  server.on("upgrade", (req, socket, head) => {
    // Cross-Site WebSocket Hijacking: `Origin` is not checked by the browser, so a hostile page
    // could otherwise open a desktop tunnel to this host. The upgrade path gets the same three
    // guards as the HTTP routes.
    const rejectUpgrade = (status: string) => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const url = requestUrl(req);
    if (!isAllowedHost(req.headers.host, allowedHosts) || url === undefined) {
      rejectUpgrade("403 Forbidden");
      return;
    }
    if (!isAuthorized(req, url, authToken)) {
      rejectUpgrade("401 Unauthorized");
      return;
    }
    if (!isSameOrigin(req)) {
      rejectUpgrade("403 Forbidden");
      return;
    }
    if (desktopProxy.handleUpgrade(req, socket, head)) return;
    // Unknown upgrade path: close it rather than leaving the socket dangling.
    socket.destroy();
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    applySecurityHeaders(res);
    if (!isAllowedHost(req.headers.host, allowedHosts)) {
      sendJson(res, 403, { error: "Forbidden host" });
      return;
    }

    const url = requestUrl(req);
    if (url === undefined) {
      sendJson(res, 400, { error: "Invalid request URL" });
      return;
    }
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/healthz") {
      const readiness = supervisor.getReadiness();
      sendJson(res, readiness.ok ? 200 : 503, readiness);
      return;
    }

    if ((method === "GET" || method === "HEAD") && url.pathname === "/") {
      // `HEAD` is the same route without a body: `curl -I /` used to fall through to the 404 below,
      // which made the one cache-aware route on this server the one a script could not probe.
      const headOnly = method === "HEAD";
      // `no-cache` (must revalidate, may store) instead of `no-store`: an ETag cannot work if the
      // browser is forbidden from keeping the bytes at all. Revalidation is one conditional request
      // and a 304, which is the cheap path this route is meant to have.
      const headers: Record<string, string> = {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
        vary: "Accept-Encoding",
        etag: htmlEtag,
      };
      if (etagMatches(req.headers["if-none-match"], htmlEtag)) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      if (acceptsGzip(req.headers["accept-encoding"])) {
        htmlGzip ??= gzipSync(htmlBody);
        res.writeHead(200, {
          ...headers,
          "content-encoding": "gzip",
          "content-length": String(htmlGzip.length),
        });
        res.end(headOnly ? undefined : htmlGzip);
        return;
      }
      res.writeHead(200, { ...headers, "content-length": String(htmlBody.length) });
      res.end(headOnly ? undefined : htmlBody);
      return;
    }

    if (!isAuthorized(req, url, authToken)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    if ((method === "POST" || method === "PUT" || method === "DELETE") && !isSameOrigin(req)) {
      sendJson(res, 403, { error: "Cross-origin mutation rejected" });
      return;
    }

    // Any body-carrying mutation must be declared as JSON before anything reads it, including the
    // control proxy: it used to run first, so `/api/control/v1/*` mutations skipped this check, and
    // `DELETE /api/auth/opencode` skipped it entirely (#107). `PUT` keeps its 405 from the proxy
    // (it never forwards one) and is guarded below, where the only PUT route lives.
    const isJsonRequest = (): boolean =>
      (req.headers["content-type"] ?? "").toLowerCase().includes("application/json");
    const rejectNonJson = (): void => {
      sendJson(res, 415, { error: "Content-Type must be application/json" });
    };

    if ((method === "POST" || method === "DELETE") && !isJsonRequest()) {
      rejectNonJson();
      return;
    }

    if (handleDesktopStatic(req, res, url, sendJson)) return;

    if (controlProxy.handle(req, res, url)) return;

    if (method === "PUT" && !isJsonRequest()) {
      rejectNonJson();
      return;
    }

    if (method === "GET" && url.pathname === "/api/status") {
      // `sse` is additive: the browser's snapshot validator reads the fields it knows and ignores
      // the rest, so the wire shape the Control UI depends on is unchanged.
      // #131: which credential store answered, so "model selected but provider not configured"
      // is visible on the status surface instead of only in a failed turn. Additive field — the
      // Control UI ignores keys it does not know.
      const auth = getOpenCodeAuthStatus(supervisor.paths.dataDir);
      sendJson(res, 200, {
        ...supervisor.getSnapshot(),
        sse: { clients: sseClients.size, droppedEvents: sseDroppedEvents() },
        auth: {
          configured: auth.configured,
          source: auth.source,
          fingerprint: auth.fingerprint,
          warnings: auth.warnings,
        },
      });
      return;
    }

    if (method === "GET" && url.pathname === "/api/events") {
      if (sseClients.size >= maxSseClients) {
        sendJson(res, 503, { error: "Too many SSE connections" });
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      res.flushHeaders?.();
      sseClients.add(res);

      // #118: bounded and backpressure-aware instead of `res.write()` with no return value checked.
      const writer = createSseWriter(res, { maxQueuedEvents: 200 });
      sseWriters.add(writer);
      writer.event("status", supervisor.getSnapshot());

      const unsubscribe = supervisor.subscribe((event: WatchdogEvent) => {
        if (event.type === "status") {
          writer.event("status", event.snapshot);
        } else {
          writer.event("log", { line: event.line, ts: event.ts });
        }
      });

      const keepalive = setInterval(() => {
        writer.comment("keepalive");
      }, 15_000);
      keepalive.unref();

      const cleanup = () => {
        clearInterval(keepalive);
        unsubscribe();
        sseClients.delete(res);
        // `delete` is the once-guard: both `req` and `res` emit close for one disconnect.
        if (sseWriters.delete(writer)) sseDroppedOnClose += writer.droppedEvents;
      };

      req.on("close", cleanup);
      res.on("close", cleanup);
      return;
    }

    if (method === "POST" && url.pathname === "/api/actions/swap") {
      const body = await readJsonBody(req);
      const reason =
        typeof body.reason === "string" && body.reason.trim() !== ""
          ? body.reason.trim()
          : "Manual swap from dashboard";
      const result = supervisor.triggerManualSwap(reason);
      sendJson(res, 202, { ok: true, action: "swap", ...result });
      return;
    }

    if (method === "POST" && url.pathname === "/api/actions/restart") {
      supervisor.triggerManualRestart();
      sendJson(res, 202, { ok: true, action: "restart" });
      return;
    }

    if (method === "POST" && url.pathname === "/api/actions/rollback") {
      const body = await readJsonBody(req);
      const reason =
        typeof body.reason === "string" && body.reason.trim() !== ""
          ? body.reason.trim()
          : "Manual rollback from dashboard";
      const result = supervisor.triggerManualRollback(reason);
      sendJson(res, 202, { ok: true, action: "rollback", ...result });
      return;
    }

    if (method === "GET" && url.pathname === "/api/auth/opencode") {
      sendJson(res, 200, getOpenCodeAuthStatus(supervisor.paths.dataDir));
      return;
    }

    if (method === "POST" && url.pathname === "/api/auth/opencode") {
      const body = await readJsonBody(req);
      const apiKey = typeof body.apiKey === "string" ? body.apiKey : undefined;
      const provider = typeof body.provider === "string" ? body.provider : undefined;
      const modelId = typeof body.modelId === "string" ? body.modelId : undefined;
      const restart = body.restart === true;

      let status: ReturnType<typeof saveOpenCodeAuth>;
      try {
        status = saveOpenCodeAuth({
          dataDir: supervisor.paths.dataDir,
          apiKey,
          provider,
          modelId,
          // #142: the live store is only writable by a caller that says so explicitly, so a probe
          // that resolves the real paths cannot empty it by accident.
          allowRealStore: true,
          // #131/#132: the write only reaches the agent when the slot restarts, so the audit trail
          // has to say whether that restart was requested.
          restartRequested: restart,
          where: supervisor.deployState(),
        });
      } catch (error) {
        // #142: the write guard refused. Say why instead of letting it surface as an opaque 500 —
        // this is the one message an operator needs, and it names the path that was protected.
        sendJson(res, 409, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }

      supervisor.appendExternalLog(
        `[watchdog] Updated OpenCode Go auth / model config (provider=${status.modelConfig?.provider ?? "unchanged"}, model=${status.modelConfig?.modelId ?? "unchanged"}, source=${status.source ?? "none"}, key=${status.fingerprint ?? "none"}${restart ? ", restarting to apply" : ""}).`,
      );
      for (const warning of status.warnings) {
        supervisor.appendExternalLog(`[watchdog] OpenCode auth: ${warning}`);
      }

      if (restart) {
        supervisor.triggerManualRestart();
      }
      sendJson(res, 200, { ok: true, status, restarted: restart });
      return;
    }

    if (method === "DELETE" && url.pathname === "/api/auth/opencode") {
      // #140 P2-4: a clear takes the same `restart` flag the save path has always had. Without it the
      // store was emptied while the running agent kept its boot-time key, and the log line claimed a
      // state no process was in.
      const body = await readJsonBody(req);
      const restart = body.restart === true;
      let status: ReturnType<typeof clearOpenCodeAuth>;
      try {
        status = clearOpenCodeAuth(supervisor.paths.dataDir, process.env, {
          restartRequested: restart,
          // #142: explicit, because emptying the live store is exactly what a probe did by accident.
          allowRealStore: true,
          where: supervisor.deployState(),
        });
      } catch (error) {
        // #142: see the save path — a refusal is a 409 that names the protected path, not a 500.
        sendJson(res, 409, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      const removed = (status.removedEntries ?? []).map((entry) => entry.entryKey);
      supervisor.appendExternalLog(
        `[watchdog] Cleared OpenCode credentials from ${status.authFilePath} ` +
          `(${removed.length === 0 ? "no entry to remove" : `removed ${removed.join(", ")}`}; ${describeClearOutcome(status)})` +
          (restart
            ? "; restarting the active slot to apply it."
            : "; the running agent keeps its boot-time key until the next restart."),
      );
      for (const warning of status.warnings) {
        supervisor.appendExternalLog(`[watchdog] OpenCode auth: ${warning}`);
      }
      if (restart) {
        supervisor.triggerManualRestart();
      }
      sendJson(res, 200, { ok: true, status, restarted: restart });
      return;
    }

    if (method === "GET" && url.pathname === "/api/config") {
      const configPath = join(supervisor.paths.dataDir, "phoenix.config.json");
      const config = readJsonIfExists<Record<string, unknown>>(configPath) ?? null;
      sendJson(res, 200, { path: configPath, config });
      return;
    }

    if (method === "PUT" && url.pathname === "/api/config") {
      const body = await readJsonBody(req);
      const candidate = isPlainObject(body.config) ? body.config : body;
      const err = validateDashboardConfigPayload(candidate);
      if (err !== undefined) {
        sendJson(res, 400, { error: err });
        return;
      }
      const configPath = join(supervisor.paths.dataDir, "phoenix.config.json");
      writeJsonAtomic(configPath, candidate);
      const model = (candidate as { model?: { provider?: string; modelId?: string } }).model;
      if (model?.provider && model?.modelId) {
        writeJsonAtomic(join(supervisor.paths.dataDir, "model-config.json"), {
          provider: model.provider,
          modelId: model.modelId,
          updatedAt: Date.now(),
        });
      }
      supervisor.appendExternalLog(
        "[watchdog] Updated phoenix.config.json (hot-reloaded by agent on next turn).",
      );
      sendJson(res, 200, { ok: true, path: configPath, config: candidate });
      return;
    }

    if (method === "POST" && url.pathname === "/api/auth/opencode/cli") {
      const body = await readJsonBody(req);
      const subcommand = body.subcommand === "list" ? "list" : "login";
      const result = startOpenCodeAuthCli(subcommand, (line) => {
        supervisor.appendExternalLog(line);
      });
      sendJson(res, result.started ? 202 : (result.statusCode ?? 400), result);
      return;
    }

    if (method === "GET" && url.pathname === "/api/usage") {
      const usagePath = join(supervisor.paths.dataDir, "usage-snapshot.json");
      const usage = readJsonIfExists<Record<string, unknown>>(usagePath) ?? null;
      sendJson(res, 200, { usage });
      return;
    }

    if (method === "GET" && url.pathname === "/api/audit") {
      const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "30", 10);
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 200) : 30;
      const events = readWatchdogAudit(supervisor.paths.dataDir, limit);
      sendJson(res, 200, { events });
      return;
    }

    if (method === "GET" && url.pathname === "/api/backups") {
      const backups = listWatchdogBackups(supervisor.paths.runtimeDir).map((b) => ({
        name: b.name,
        sizeBytes: b.sizeBytes,
        createdAt: b.createdAt,
        files: b.files ?? 1,
      }));
      sendJson(res, 200, { backups });
      return;
    }

    if (method === "POST" && url.pathname === "/api/actions/backup") {
      try {
        const cfg = readJsonIfExists<{ backups?: { retainCount?: number } }>(
          join(supervisor.paths.dataDir, "phoenix.config.json"),
        );
        const retainCount = cfg?.backups?.retainCount ?? 7;
        const created = createWatchdogSqliteBackup(
          supervisor.paths.dataDir,
          supervisor.paths.runtimeDir,
          retainCount,
        );
        supervisor.appendExternalLog(
          `[watchdog] Created SQLite backup ${created.name} (${Math.round(created.sizeBytes / 1024)} KiB).`,
        );
        sendJson(res, 201, {
          ok: true,
          backup: {
            name: created.name,
            sizeBytes: created.sizeBytes,
            createdAt: created.createdAt,
          },
        });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "GET" && url.pathname.startsWith("/api/backups/")) {
      let requested: string;
      try {
        requested = decodeURIComponent(url.pathname.slice("/api/backups/".length));
      } catch {
        // Malformed percent-encoding in the name: a bad request, never a crash (#107).
        sendJson(res, 400, { error: "Invalid backup name" });
        return;
      }
      const filePath = resolveBackupDownloadPath(supervisor.paths.runtimeDir, requested);
      if (!filePath) {
        sendJson(res, 404, { error: "Backup not found" });
        return;
      }
      let size: number;
      try {
        size = statSync(filePath).size;
      } catch {
        sendJson(res, 404, { error: "Backup not found" });
        return;
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(size),
        "content-disposition": `attachment; filename="${requested}"`,
        "cache-control": "no-store",
      });
      // `pipeline` tears the response down if the read stream errors mid-transfer; a bare
      // `.pipe()` leaves an unhandled 'error' event, which kills the process.
      pipeline(createReadStream(filePath), res, () => {
        if (!res.writableEnded) res.destroy();
      });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  }

  return {
    server,

    async start() {
      await new Promise<void>((resolveStart, rejectStart) => {
        server.once("error", rejectStart);
        server.listen(port, host, () => {
          server.off("error", rejectStart);
          resolveStart();
        });
      });
      const addr = server.address() as AddressInfo;
      return { host: addr.address, port: addr.port };
    },

    async stop() {
      controlProxy.stop();
      // `server.close()` only waits for HTTP connections: an upgraded desktop tunnel is no longer
      // tracked by the server, so without this the close callback never fires (#107).
      desktopProxy.close();
      for (const client of sseClients) {
        client.end();
      }
      sseClients.clear();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}
