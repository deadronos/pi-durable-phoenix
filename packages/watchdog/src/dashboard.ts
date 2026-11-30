import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { renderDashboardHtml } from "./dashboard-ui.ts";
import {
  clearOpenCodeAuth,
  getOpenCodeAuthStatus,
  saveOpenCodeAuth,
  startOpenCodeAuthCli,
} from "./opencode-auth.ts";
import type { WatchdogEvent, WatchdogSupervisor } from "./watchdog.ts";

export interface DashboardOptions {
  host?: string;
  port?: number;
}

export interface DashboardServer {
  readonly server: Server;
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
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
    if (total > 16 * 1024) {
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

export function createDashboardServer(
  supervisor: WatchdogSupervisor,
  options: DashboardOptions = {},
): DashboardServer {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3030;
  const html = renderDashboardHtml();
  const sseClients = new Set<ServerResponse>();

  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(html);
      return;
    }

    if (method === "GET" && url.pathname === "/healthz") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "GET" && url.pathname === "/api/status") {
      sendJson(res, 200, supervisor.getSnapshot());
      return;
    }

    if (method === "GET" && url.pathname === "/api/events") {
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

    if (method === "POST" && url.pathname === "/api/auth/opencode/cli") {
      const body = await readJsonBody(req);
      const subcommand = body.subcommand === "list" ? "list" : "login";
      const result = startOpenCodeAuthCli(subcommand, (line) => {
        supervisor.appendExternalLog(line);
      });
      sendJson(res, result.started ? 202 : 400, result);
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
