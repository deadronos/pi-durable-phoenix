import { timingSafeEqual } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createAgentControlProxy } from "./agent-control-proxy.ts";
import { createDesktopSocketProxy, handleDesktopStatic } from "./desktop-proxy.ts";
import {
  createWatchdogSqliteBackup,
  listWatchdogBackups,
  readWatchdogAudit,
  resolveBackupDownloadPath,
} from "./audit-backups.ts";
import { renderDashboardHtml } from "./dashboard-ui.ts";
import {
  clearOpenCodeAuth,
  getOpenCodeAuthStatus,
  saveOpenCodeAuth,
  startOpenCodeAuthCli,
} from "./opencode-auth.ts";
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

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(payload);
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
  const sseClients = new Set<ServerResponse>();
  const controlProxy = createAgentControlProxy(supervisor.paths.dataDir, maxSseClients, sendJson);
  // noVNC on the dashboard (#89): the desktop is raw RFB, which no browser can open directly.
  const desktopProxy = createDesktopSocketProxy({ dataDir: supervisor.paths.dataDir });

  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });
  server.on("upgrade", (req, socket, head) => {
    if (desktopProxy.handleUpgrade(req, socket, head)) return;
    // Unknown upgrade path: close it rather than leaving the socket dangling.
    socket.destroy();
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isAllowedHost(req.headers.host, allowedHosts)) {
      sendJson(res, 403, { error: "Forbidden host" });
      return;
    }

    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/healthz") {
      const readiness = supervisor.getReadiness();
      sendJson(res, readiness.ok ? 200 : 503, readiness);
      return;
    }

    if (method === "GET" && url.pathname === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(html);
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

    if (handleDesktopStatic(req, res, url, sendJson)) return;

    if (controlProxy.handle(req, res, url)) return;

    if (method === "POST" || method === "PUT") {
      const contentType = req.headers["content-type"] ?? "";
      if (!contentType.toLowerCase().includes("application/json")) {
        sendJson(res, 415, { error: "Content-Type must be application/json" });
        return;
      }
    }

    if (method === "GET" && url.pathname === "/api/status") {
      sendJson(res, 200, supervisor.getSnapshot());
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

      const writeEvent = (eventName: string, data: unknown) => {
        if (!res.writableEnded) {
          res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
        }
      };

      writeEvent("status", supervisor.getSnapshot());

      const unsubscribe = supervisor.subscribe((event: WatchdogEvent) => {
        if (event.type === "status") {
          writeEvent("status", event.snapshot);
        } else {
          writeEvent("log", { line: event.line, ts: event.ts });
        }
      });

      const keepalive = setInterval(() => {
        if (!res.writableEnded) {
          res.write(": keepalive\n\n");
        }
      }, 15_000);
      keepalive.unref();

      const cleanup = () => {
        clearInterval(keepalive);
        unsubscribe();
        sseClients.delete(res);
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

      const status = saveOpenCodeAuth({
        dataDir: supervisor.paths.dataDir,
        apiKey,
        provider,
        modelId,
      });

      supervisor.appendExternalLog(
        `[watchdog] Updated OpenCode Go auth / model config (provider=${status.modelConfig?.provider ?? "unchanged"}, model=${status.modelConfig?.modelId ?? "unchanged"}).`,
      );

      if (restart) {
        supervisor.triggerManualRestart();
      }
      sendJson(res, 200, { ok: true, status, restarted: restart });
      return;
    }

    if (method === "DELETE" && url.pathname === "/api/auth/opencode") {
      const status = clearOpenCodeAuth(supervisor.paths.dataDir);
      supervisor.appendExternalLog("[watchdog] Cleared opencode-go key from auth.json.");
      sendJson(res, 200, { ok: true, status });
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
      const requested = decodeURIComponent(url.pathname.slice("/api/backups/".length));
      const filePath = resolveBackupDownloadPath(supervisor.paths.runtimeDir, requested);
      if (!filePath) {
        sendJson(res, 404, { error: "Backup not found" });
        return;
      }
      const stat = statSync(filePath);
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(stat.size),
        "content-disposition": `attachment; filename="${requested}"`,
        "cache-control": "no-store",
      });
      createReadStream(filePath).pipe(res);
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
