import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream";
import {
  CONTROL_UI_SOCKET_NAME,
  collectBoundedBytes,
  isControlUiRequestId,
  isControlUiSessionKey,
  normalizeControlUiTranscriptRequest,
} from "../../core/src/node.ts";
import { requireJsonContentType } from "./http-content-type.ts";

const PREFIX = "/api/control";
const UNAVAILABLE = "Agent control adapter unavailable";
const BODY_LIMIT = 64 * 1024;
/**
 * The agent's Control UI SSE adapter sends a heartbeat every 15 s (`EVENT_HEARTBEAT_MS` in
 * `packages/agent/src/control-ui/adapter.ts`). An inactivity timeout only has to catch a *dead*
 * upstream, so it sits at eight heartbeats: a stream that is alive but late (a busy event loop, a
 * few lost heartbeats) must not be cut, which is what a 45 s value risked (#118).
 */
const AGENT_HEARTBEAT_MS = 15_000;
const STREAM_INACTIVITY_TIMEOUT_MS = AGENT_HEARTBEAT_MS * 8;

function canonicalKey(segment: string): string | undefined {
  let key: string;
  try {
    key = decodeURIComponent(segment);
  } catch {
    return undefined;
  }
  return isControlUiSessionKey(key) &&
    encodeURIComponent(key).toLowerCase() === segment.toLowerCase()
    ? key
    : undefined;
}

function transcriptPath(segment: string, query: URLSearchParams): string | undefined {
  const key = canonicalKey(segment);
  if (key === undefined) return undefined;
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

/** Chat mutations are an explicit allowlist; nothing else may carry a body upstream. */
function resolveMutationPath(path: string): string | undefined {
  if (path === "/v1/sessions") return path;
  const prompt = /^\/v1\/sessions\/([^/]+)\/prompt$/.exec(path)?.[1];
  if (prompt !== undefined) {
    const key = canonicalKey(prompt);
    return key === undefined ? undefined : `/v1/sessions/${encodeURIComponent(key)}/prompt`;
  }
  const action = /^\/v1\/sessions\/([^/]+)\/actions\/(steer|abort|compact)$/.exec(path);
  if (action !== null) {
    const key = canonicalKey(action[1] ?? "");
    return key === undefined
      ? undefined
      : `/v1/sessions/${encodeURIComponent(key)}/actions/${action[2]}`;
  }
  const approval = /^\/v1\/approvals\/([^/]+)$/.exec(path)?.[1];
  if (approval === undefined) return undefined;
  let requestId: string;
  try {
    requestId = decodeURIComponent(approval);
  } catch {
    return undefined;
  }
  return isControlUiRequestId(requestId)
    ? `/v1/approvals/${encodeURIComponent(requestId)}`
    : undefined;
}

function declaredContentLength(header: string | string[] | undefined): number | undefined {
  if (header === undefined) return 0;
  return typeof header === "string" && /^\d+$/.test(header) ? Number(header) : undefined;
}

export function createAgentControlProxy(
  dataDir: string,
  maxSseClients: number,
  sendJson: (res: ServerResponse, status: number, body: { error: string }) => void,
) {
  const socketPath = join(dataDir, CONTROL_UI_SOCKET_NAME);
  const clients = new Set<ServerResponse>();
  let streams = 0;

  function forward(
    res: ServerResponse,
    target: string,
    method: "GET" | "POST",
    body?: Buffer,
  ): void {
    const isStream =
      method === "GET" && (target === "/v1/events" || target.startsWith("/v1/events?"));
    if (isStream && streams >= maxSseClients) {
      sendJson(res, 503, { error: "Too many SSE connections" });
      return;
    }
    clients.add(res);
    if (isStream) streams++;
    const headers =
      body === undefined
        ? undefined
        : { "content-type": "application/json", "content-length": String(body.length) };
    const timeout = method === "POST" ? 60_000 : 10_000;
    const upstream = request(
      { socketPath, path: target, method, agent: false, headers },
      (incoming) => {
        const status = incoming.statusCode ?? 502;
        const streaming = isStream && status === 200;
        const type = streaming ? "text/event-stream" : "application/json";
        if (incoming.headers["content-type"]?.split(";", 1)[0]?.trim() !== type) {
          incoming.destroy();
          sendJson(res, 503, { error: UNAVAILABLE });
          return;
        }
        upstream.setTimeout(streaming ? STREAM_INACTIVITY_TIMEOUT_MS : timeout);
        res.writeHead(status, {
          "content-type": `${type}; charset=utf-8`,
          "cache-control": "no-store, no-transform",
        });
        if (streaming) res.flushHeaders();
        pipeline(incoming, res, () => {});
      },
    );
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
    upstream.end(body);
  }

  function handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    const rawPath = req.url?.split("?", 1)[0] ?? "";
    if (!rawPath.startsWith(PREFIX + "/") && !url.pathname.startsWith(PREFIX + "/")) {
      return false;
    }
    const inner = rawPath.startsWith(PREFIX + "/") ? rawPath.slice(PREFIX.length) : undefined;
    const getPath = inner !== undefined ? resolveAgentPath(inner, url.searchParams) : undefined;
    const postPath = inner !== undefined ? resolveMutationPath(inner) : undefined;
    if (getPath === undefined && postPath === undefined) {
      sendJson(res, 404, { error: "Not found" });
      return true;
    }
    const allow = [
      ...(getPath !== undefined ? ["GET"] : []),
      ...(postPath !== undefined ? ["POST"] : []),
    ].join(", ");
    if (
      !(req.method === "GET" && getPath !== undefined) &&
      !(req.method === "POST" && postPath !== undefined)
    ) {
      res.setHeader("allow", allow);
      sendJson(res, 405, { error: "Method not allowed" });
      return true;
    }
    if (req.method === "POST" && !requireJsonContentType(req, res, sendJson)) return true;

    const contentLength = declaredContentLength(req.headers["content-length"]);
    if (contentLength === undefined) {
      res.setHeader("connection", "close");
      sendJson(res, 400, { error: "Invalid content length" });
      return true;
    }
    if (req.method === "GET") {
      if (contentLength > 0 || req.headers["transfer-encoding"] !== undefined) {
        sendJson(res, 400, { error: "Request body is not supported" });
        return true;
      }
      forward(res, getPath!, "GET");
      return true;
    }
    if (contentLength > BODY_LIMIT) {
      res.setHeader("connection", "close");
      sendJson(res, 413, { error: "Request body too large" });
      return true;
    }
    const targetPath = postPath!;
    void (async () => {
      try {
        const bytes = await collectBoundedBytes(req, BODY_LIMIT);
        if (res.headersSent || res.destroyed || res.writableEnded) return;
        if (bytes === undefined) {
          res.setHeader("connection", "close");
          sendJson(res, 413, { error: "Request body too large" });
          return;
        }
        forward(res, targetPath, "POST", bytes);
      } catch {
        if (!res.headersSent && !res.destroyed && !res.writableEnded) {
          res.setHeader("connection", "close");
          sendJson(res, 400, { error: "Request body could not be read" });
        }
      }
    })();
    return true;
  }

  return {
    handle,
    stop() {
      for (const client of clients) client.destroy();
    },
  };
}
