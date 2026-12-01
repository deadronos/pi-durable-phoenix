import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream";
import {
  CONTROL_UI_SOCKET_NAME,
  isControlUiSessionKey,
  normalizeControlUiTranscriptRequest,
} from "../../core/src/control-ui.ts";

const PREFIX = "/api/control";
const UNAVAILABLE = "Agent control adapter unavailable";

function transcriptPath(segment: string, query: URLSearchParams): string | undefined {
  let key: string;
  try {
    key = decodeURIComponent(segment);
  } catch {
    return undefined;
  }
  if (
    !isControlUiSessionKey(key) ||
    encodeURIComponent(key).toLowerCase() !== segment.toLowerCase()
  ) {
    return undefined;
  }
  const { limit, before } = normalizeControlUiTranscriptRequest({
    limit: query.has("limit") ? Number(query.get("limit")) : undefined,
    before: query.get("before"),
  });
  const params = new URLSearchParams({ limit: String(limit) });
  if (before !== undefined) params.set("before", before);
  return `/v1/sessions/${encodeURIComponent(key)}/transcript?${params}`;
}

function resolveAgentPath(path: string, query: URLSearchParams): string | undefined {
  if (path === "/v1/capabilities" || path === "/v1/sessions") return path;
  if (path === "/v1/events") {
    const key = query.get("session");
    if (key === null) return path;
    return isControlUiSessionKey(key) ? `${path}?session=${encodeURIComponent(key)}` : undefined;
  }
  const key = /^\/v1\/sessions\/([^/]+)\/transcript$/.exec(path)?.[1];
  return key === undefined ? undefined : transcriptPath(key, query);
}

export function createAgentControlProxy(
  dataDir: string,
  maxSseClients: number,
  sendJson: (res: ServerResponse, status: number, body: { error: string }) => void,
) {
  const socketPath = join(dataDir, CONTROL_UI_SOCKET_NAME);
  const clients = new Set<ServerResponse>();
  let streams = 0;

  function handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    const rawPath = req.url?.split("?", 1)[0] ?? "";
    if (!rawPath.startsWith(PREFIX + "/") && !url.pathname.startsWith(PREFIX + "/")) {
      return false;
    }
    const path = rawPath.startsWith(PREFIX + "/")
      ? resolveAgentPath(rawPath.slice(PREFIX.length), url.searchParams)
      : undefined;
    if (path === undefined) {
      sendJson(res, 404, { error: "Not found" });
      return true;
    }
    if (req.method !== "GET") {
      res.setHeader("allow", "GET");
      sendJson(res, 405, { error: "Method not allowed" });
      return true;
    }
    if (Number(req.headers["content-length"] ?? 0) > 0 || req.headers["transfer-encoding"]) {
      sendJson(res, 400, { error: "Request body is not supported" });
      return true;
    }

    const isStream = path === "/v1/events" || path.startsWith("/v1/events?");
    if (isStream && streams >= maxSseClients) {
      sendJson(res, 503, { error: "Too many SSE connections" });
      return true;
    }
    clients.add(res);
    if (isStream) streams++;
    const upstream = request({ socketPath, path, method: "GET", agent: false }, (incoming) => {
      const status = incoming.statusCode ?? 502;
      const streaming = isStream && status === 200;
      const type = streaming ? "text/event-stream" : "application/json";
      if (incoming.headers["content-type"]?.split(";", 1)[0]?.trim() !== type) {
        incoming.destroy();
        sendJson(res, 503, { error: UNAVAILABLE });
        return;
      }
      upstream.setTimeout(streaming ? 45_000 : 10_000);
      res.writeHead(status, {
        "content-type": `${type}; charset=utf-8`,
        "cache-control": "no-store, no-transform",
      });
      if (streaming) res.flushHeaders();
      pipeline(incoming, res, () => {});
    });
    upstream.setTimeout(10_000, () => upstream.destroy(new Error(UNAVAILABLE)));
    upstream.on("error", () => {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else sendJson(res, 503, { error: UNAVAILABLE });
    });
    res.once("close", () => {
      clients.delete(res);
      if (isStream) streams--;
      upstream.destroy();
    });
    upstream.end();
    return true;
  }

  return {
    handle,
    stop() {
      for (const client of clients) client.destroy();
    },
  };
}
