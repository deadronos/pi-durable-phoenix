import type { IncomingMessage, ServerResponse } from "node:http";
import { getOpenCodeAuthStatus } from "../opencode-auth.ts";
import { createSseWriter } from "../sse-writer.ts";
import type { DashboardRouteContext } from "./types.ts";

export function createStatusEventRoutes(context: DashboardRouteContext) {
  return async (
    method: string,
    pathname: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> => {
    const { supervisor, sendJson, sseClients, sseWriters } = context;
    if (method === "GET" && pathname === "/api/status") {
      const auth = getOpenCodeAuthStatus(supervisor.paths.dataDir);
      sendJson(res, 200, {
        ...supervisor.getSnapshot(),
        sse: { clients: sseClients.size, droppedEvents: context.sseDroppedEvents() },
        auth: {
          configured: auth.configured,
          source: auth.source,
          fingerprint: auth.fingerprint,
          warnings: auth.warnings,
        },
      });
      return true;
    }
    if (method !== "GET" || pathname !== "/api/events") return false;
    if (sseClients.size >= context.maxSseClients) {
      sendJson(res, 503, { error: "Too many SSE connections" });
      return true;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    });
    res.flushHeaders?.();
    sseClients.add(res);
    const writer = createSseWriter(res, { maxQueuedEvents: 200 });
    sseWriters.add(writer);
    writer.event("status", supervisor.getSnapshot());
    const unsubscribe = supervisor.subscribe((event) => {
      if (event.type === "status") writer.event("status", event.snapshot);
      else writer.event("log", { line: event.line, ts: event.ts });
    });
    const keepalive = setInterval(() => writer.comment("keepalive"), 15_000);
    keepalive.unref();
    const cleanup = () => {
      clearInterval(keepalive);
      unsubscribe();
      sseClients.delete(res);
      if (sseWriters.delete(writer)) context.onSseWriterClosed(writer);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
    return true;
  };
}
