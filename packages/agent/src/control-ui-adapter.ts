import { accessSync, chmodSync, constants, lstatSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";
import {
  CONTROL_UI_SOCKET_NAME,
  isControlUiSessionKey,
  normalizeControlUiActionRequest,
  normalizeControlUiPromptRequest,
  normalizeControlUiSessionCreateRequest,
  normalizeControlUiTranscriptRequest,
  redactText,
} from "@pi-phoenix/core";
import type { ControlUiEventSink } from "./control-ui-projection.ts";
import type { PhoenixRuntime } from "./runtime.ts";

const REQUEST_LIMIT = 64 * 1024;
const EVENT_HEARTBEAT_MS = 15_000;
const SOCKET_PROBE_TIMEOUT_MS = 1_000;

type AdapterRuntime = Pick<
  PhoenixRuntime,
  | "controlUiCapabilities"
  | "controlUiSnapshot"
  | "controlUiTranscript"
  | "controlUiObserve"
  | "controlUiSessionConversationId"
  | "createChatSession"
  | "enqueueControlUiPrompt"
  | "abort"
  | "compact"
  | "resolveApproval"
> & { config: Pick<PhoenixRuntime["config"], "dataDir"> };

type Body = { ok: true; value: unknown } | { ok: false; status: number; error: string };

/**
 * A declared body length, or `undefined` when the header is not a plain non-negative integer.
 * Node's HTTP parser rejects such a header on the wire, but an in-process caller (a test, or a
 * future transport) need not: `Number("abc")` is `NaN`, and `NaN > 0` is false, which would let a
 * malformed GET body through the "no body" guard.
 */
export function declaredContentLength(header: string | undefined): number | undefined {
  if (header === undefined) return 0;
  return /^[0-9]+$/.test(header) ? Number(header) : undefined;
}

async function readJsonBody(req: IncomingMessage): Promise<Body> {
  const length = declaredContentLength(req.headers["content-length"]);
  if (length === undefined) return { ok: false, status: 400, error: "Invalid content length" };
  if (length > REQUEST_LIMIT) return { ok: false, status: 413, error: "Request body too large" };
  if (req.headers["transfer-encoding"] !== undefined) {
    return { ok: false, status: 400, error: "Chunked request bodies are not supported" };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > REQUEST_LIMIT) return { ok: false, status: 413, error: "Request body too large" };
    chunks.push(buffer);
  }
  try {
    const text = Buffer.concat(chunks).toString("utf8");
    return { ok: true, value: text === "" ? {} : JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON body" };
  }
}

export type ControlUiAdapter = {
  start(): Promise<{ socketPath: string }>;
  stop(): Promise<void>;
};

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

function missing(res: ServerResponse): void {
  json(res, 404, { error: "Not found" });
}

function hasActiveListener(path: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = createConnection(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve(false);
      else reject(error);
    });
    probe.setTimeout(SOCKET_PROBE_TIMEOUT_MS, () => {
      probe.destroy();
      reject(new Error("Timed out checking the existing control UI socket"));
    });
  });
}

async function clearStaleSocket(path: string): Promise<void> {
  const prior = lstatSync(path, { throwIfNoEntry: false });
  if (prior === undefined) return;
  if (!prior.isSocket() || prior.uid !== process.getuid?.()) {
    throw new Error("The control UI socket path is occupied by a different file or owner");
  }
  if (await hasActiveListener(path)) throw new Error("The control UI socket is already listening");

  const current = lstatSync(path, { throwIfNoEntry: false });
  if (current === undefined) return;
  if (current.ino !== prior.ino || current.dev !== prior.dev) {
    throw new Error("The control UI socket path changed during startup");
  }
  unlinkSync(path);
}

export function createControlUiAdapter(runtime: AdapterRuntime): ControlUiAdapter {
  const socketPath = join(runtime.config.dataDir, CONTROL_UI_SOCKET_NAME);
  const streams = new Set<() => void>();
  let starting: Promise<{ socketPath: string }> | undefined;
  let stopping: Promise<void> | undefined;

  async function events(res: ServerResponse, key: string | undefined) {
    const pending = new Map<string, string>();
    let watching = true;
    let opened = false;
    let writable = true;
    let detach: (() => void) | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    const flush = () => {
      if (!watching || !opened || !writable) return;
      for (const [type, frame] of pending) {
        pending.delete(type);
        if (!res.write(frame)) {
          writable = false;
          break;
        }
      }
    };
    const drained = () => {
      writable = true;
      flush();
    };
    const finish = () => {
      if (!watching) return;
      watching = false;
      streams.delete(finish);
      res.off("drain", drained);
      if (heartbeat !== undefined) clearInterval(heartbeat);
      detach?.();
      if (!res.destroyed && !res.writableEnded) res.end();
    };
    const sink: ControlUiEventSink = {
      emit(event) {
        if (!watching) return;
        const frame = `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
        // Each event is a complete projection. While a client is slow, keep the newest
        // frame of each kind and send it as soon as the socket drains.
        pending.set(event.type, frame);
        flush();
      },
      end: finish,
    };
    streams.add(finish);
    res.once("close", finish);
    try {
      detach = await runtime.controlUiObserve(key, sink);
    } catch (error) {
      streams.delete(finish);
      throw error;
    }
    if (!watching) {
      detach?.();
      return;
    }
    if (detach === undefined) {
      streams.delete(finish);
      missing(res);
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff",
    });
    res.flushHeaders();
    opened = true;
    res.on("drain", drained);
    heartbeat = setInterval(() => {
      if (writable) writable = res.write(": heartbeat\n\n");
    }, EVENT_HEARTBEAT_MS);
    heartbeat.unref();
    flush();
  }

  async function post(req: IncomingMessage, res: ServerResponse, path: string) {
    const body = await readJsonBody(req);
    if (!body.ok) {
      res.setHeader("Connection", "close");
      json(res, body.status, { error: body.error });
      return;
    }
    try {
      if (path === "/v1/sessions") {
        const created = await runtime.createChatSession(
          normalizeControlUiSessionCreateRequest(body.value),
        );
        json(res, 201, created);
        return;
      }
      const promptMatch = /^\/v1\/sessions\/([^/]+)\/prompt$/.exec(path);
      if (promptMatch !== null) {
        let key = "";
        try {
          key = decodeURIComponent(promptMatch[1] ?? "");
        } catch {
          // Treated like any other unknown session below.
        }
        const request = normalizeControlUiPromptRequest(key, body.value);
        if (request === undefined) {
          json(res, 400, { error: "Invalid prompt request" });
          return;
        }
        json(res, 202, await runtime.enqueueControlUiPrompt(request));
        return;
      }
      const actionMatch = /^\/v1\/sessions\/([^/]+)\/actions\/(steer|abort|compact)$/.exec(path);
      if (actionMatch !== null) {
        let key = "";
        try {
          key = decodeURIComponent(actionMatch[1] ?? "");
        } catch {
          // Rejected below.
        }
        if (!isControlUiSessionKey(key)) {
          json(res, 400, { error: "Invalid session key" });
          return;
        }
        const conversationId = await runtime.controlUiSessionConversationId(key);
        if (conversationId === undefined) {
          json(res, 404, { error: "Unknown session" });
          return;
        }
        if (actionMatch[2] === "steer") {
          const request = normalizeControlUiPromptRequest(key, body.value);
          if (request === undefined) {
            json(res, 400, { error: "Invalid steer request" });
            return;
          }
          json(res, 202, await runtime.enqueueControlUiPrompt({ ...request, mode: "steer" }));
          return;
        }
        const action = normalizeControlUiActionRequest(body.value);
        if (action?.action === "abort") {
          await runtime.abort(conversationId);
          json(res, 200, { ok: true });
          return;
        }
        if (action?.action === "compact") {
          json(res, 200, {
            ok: true,
            result: await runtime.compact(action.instructions, conversationId),
          });
          return;
        }
        json(res, 400, { error: "Invalid session action" });
        return;
      }
      const approvalMatch = /^\/v1\/approvals\/([^/]+)$/.exec(path);
      if (approvalMatch !== null) {
        let requestId = "";
        try {
          requestId = decodeURIComponent(approvalMatch[1] ?? "");
        } catch {
          // Rejected below.
        }
        const action = normalizeControlUiActionRequest(body.value, requestId);
        if (action?.action !== "approve") {
          json(res, 400, { error: "Invalid approval decision" });
          return;
        }
        const result = await runtime.resolveApproval(
          action.requestId,
          action.allow,
          action.actor,
          action.reason,
        );
        if (!result.ok) {
          // Result bodies are part of #109's scope too, not just thrown errors.
          json(res, 409, { error: redactText(result.summary ?? "Approval could not be resolved") });
          return;
        }
        json(res, 200, result);
        return;
      }
      missing(res);
    } catch (error) {
      // Error messages travel to the Control UI unchanged: redact before they leave the process.
      const message = redactText(
        error instanceof Error ? error.message : "Prompt could not be admitted",
      );
      json(res, message === "Unknown session" ? 404 : 409, { error: message });
    }
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "GET" && req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      res.setHeader("Connection", "close");
      json(res, 405, { error: "Method not allowed" });
      return;
    }
    const length = declaredContentLength(req.headers["content-length"]);
    if (length === undefined) {
      res.setHeader("Connection", "close");
      json(res, 400, { error: "Invalid content length" });
      return;
    }
    if (req.method === "GET" && (length > 0 || req.headers["transfer-encoding"] !== undefined)) {
      res.setHeader("Connection", "close");
      json(res, length > REQUEST_LIMIT ? 413 : 400, { error: "Request body is not supported" });
      return;
    }

    const target = req.url ?? "";
    if (!target.startsWith("/v1/") || target.includes("#")) {
      missing(res);
      return;
    }
    const question = target.indexOf("?");
    const path = question < 0 ? target : target.slice(0, question);
    const query = new URLSearchParams(question < 0 ? "" : target.slice(question + 1));
    if (req.method === "POST") {
      await post(req, res, path);
      return;
    }
    if (path === "/v1/capabilities") {
      json(res, 200, runtime.controlUiCapabilities());
    } else if (path === "/v1/sessions") {
      json(res, 200, await runtime.controlUiSnapshot());
    } else if (path === "/v1/events") {
      const key = query.get("session");
      if (query.getAll("session").length > 1 || (key !== null && !isControlUiSessionKey(key))) {
        json(res, 400, { error: "Invalid session key" });
      } else {
        await events(res, key ?? undefined);
      }
    } else {
      const match = /^\/v1\/sessions\/([^/]+)\/transcript$/.exec(path);
      let key = "";
      try {
        key = decodeURIComponent(match?.[1] ?? "");
      } catch {
        // Malformed encodings are treated like any other unknown path.
      }
      if (!isControlUiSessionKey(key)) {
        missing(res);
        return;
      }
      const before = query.get("before");
      const limit = query.get("limit");
      const transcript = normalizeControlUiTranscriptRequest({
        limit: limit === null ? undefined : Number(limit),
        before,
      });
      if (
        query.getAll("before").length > 1 ||
        query.getAll("limit").length > 1 ||
        (before !== null && transcript.before === undefined) ||
        (limit !== null && !/^-?\d+(?:\.\d+)?$/.test(limit))
      ) {
        json(res, 400, { error: "Invalid transcript query" });
        return;
      }
      const page = await runtime.controlUiTranscript(key, transcript);
      if (page === undefined) missing(res);
      else json(res, 200, page);
    }
  }

  const server = createServer(
    { maxHeaderSize: REQUEST_LIMIT, requestTimeout: 15_000 },
    (req, res) => {
      void dispatch(req, res).catch((error: unknown) => {
        // The dashboard may be reachable without auth: log the detail, redacted, and keep the
        // response body generic. A silently dropped dispatch error is invisible during an
        // incident, which is the state #112 found this in.
        console.error(
          "[pi-phoenix] Control UI request failed:",
          redactText(error instanceof Error ? error.message : String(error)),
        );
        if (res.destroyed || res.writableEnded) return;
        if (res.headersSent) res.end();
        else json(res, 503, { error: "Session state unavailable" });
      });
    },
  );

  async function start() {
    // libuv can truncate filesystem socket names. Refuse before touching any path.
    const maxSocketPathBytes = process.platform === "linux" ? 107 : 103;
    if (Buffer.byteLength(socketPath) > maxSocketPathBytes) {
      throw new Error("The configured data directory is too long for the control UI Unix socket");
    }
    accessSync(runtime.config.dataDir, constants.W_OK | constants.X_OK);
    await clearStaleSocket(socketPath);
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      // A Unix bind is synchronous. Mask permissions during creation, including the time
      // before listen emits its asynchronous callback, then restore the process umask.
      const previous = process.umask();
      process.umask(previous | 0o177);
      try {
        server.listen(socketPath);
      } finally {
        process.umask(previous);
      }
    });
    try {
      if (!lstatSync(socketPath).isSocket()) throw new Error("The control UI socket did not bind");
      chmodSync(socketPath, 0o600);
    } catch (error) {
      await stop();
      throw error;
    }
    return { socketPath };
  }

  async function stop(): Promise<void> {
    for (const end of streams) end();
    if (!server.listening) return;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
      server.closeAllConnections();
    });
  }

  function startAdapter(): Promise<{ socketPath: string }> {
    if (stopping !== undefined) return stopping.then(startAdapter);
    starting ??= start().catch((error: unknown) => {
      starting = undefined;
      throw error;
    });
    return starting;
  }

  return {
    start: startAdapter,
    stop() {
      stopping ??= (async () => {
        await starting?.catch(() => undefined);
        await stop();
      })().finally(() => {
        starting = undefined;
        stopping = undefined;
      });
      return stopping;
    },
  };
}
