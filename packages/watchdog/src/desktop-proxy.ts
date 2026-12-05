import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import type { IncomingMessage, ServerResponse } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { extname, join, normalize, resolve } from "node:path";
import { acceptsGzip, etagMatches } from "./http-cache.ts";
import { createFrameParser, encodeFrame, OPCODE_BINARY, OPCODE_CLOSE } from "./websocket-frames.ts";

/**
 * noVNC on the dashboard (#89).
 *
 * The desktop is a raw RFB server, which no browser can open. This serves the noVNC client from
 * `/usr/share/novnc` and tunnels RFB over a WebSocket, so `http://…:3030/desktop/vnc.html` works
 * from Safari, Firefox or an iPad.
 *
 * Two deliberate choices:
 *
 * - **No `websockify`.** It only relays bytes; a `net.connect` pipe does the same with one less
 *   process and one less port.
 * - **The proxy is not authentication.** The dashboard may have no token at all, so the RFB password
 *   (`x11vnc -rfbauth`) stays the gate. The proxy only makes the port reachable through :3030.
 */

const DEFAULT_NOVNC_ROOT = "/usr/share/novnc";
const DESKTOP_PREFIX = "/desktop";
const WEBSOCKET_PATH = "/desktop/websockify";
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_VNC_PORT = 5900;
const MAX_DESKTOP_SOCKETS = 4;

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

/** Already-compressed formats are served as-is; re-encoding them just burns CPU on every request. */
const COMPRESSIBLE_TYPES = new Set([
  "text/html; charset=utf-8",
  "text/css; charset=utf-8",
  "text/plain; charset=utf-8",
  "text/javascript; charset=utf-8",
  "application/javascript; charset=utf-8",
  "image/svg+xml",
]);

/** Resolved per call, so tests (and a future config knob) can point it elsewhere. */
export function novncRoot(): string {
  return process.env.PHOENIX_NOVNC_DIR ?? DEFAULT_NOVNC_ROOT;
}

export function novncAvailable(): boolean {
  return existsSync(join(novncRoot(), "vnc.html"));
}

/** VNC port from `phoenix.config.json`, read defensively: the watchdog must not import core. */
export function resolveVncPort(dataDir: string): number {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, "phoenix.config.json"), "utf8")) as {
      desktop?: { vnc?: { port?: unknown } };
    };
    const port = raw.desktop?.vnc?.port;
    return typeof port === "number" && port >= 1024 && port <= 65_535 ? port : DEFAULT_VNC_PORT;
  } catch {
    return DEFAULT_VNC_PORT;
  }
}

/**
 * Serve `/desktop/*` from the noVNC root. Returns false when the request is not ours, so the caller
 * can keep routing.
 */
export function handleDesktopStatic(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sendJson: (res: ServerResponse, status: number, body: { error: string }) => void,
): boolean {
  if (url.pathname !== DESKTOP_PREFIX && !url.pathname.startsWith(`${DESKTOP_PREFIX}/`)) {
    return false;
  }
  if (url.pathname === WEBSOCKET_PATH) {
    // A plain GET here means the client did not upgrade; say so instead of a confusing 404.
    sendJson(res, 426, { error: "Upgrade required" });
    return true;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { error: "Method not allowed" });
    return true;
  }
  if (!novncAvailable()) {
    sendJson(res, 503, {
      error: `noVNC is not installed (${novncRoot()}/vnc.html missing); rebuild the image with the novnc package`,
    });
    return true;
  }

  const relative = url.pathname.slice(DESKTOP_PREFIX.length);
  const requested = relative === "" || relative === "/" ? "/vnc.html" : relative;
  // Decode first, then reject any `..` segment: `..%2f` survives WHATWG normalisation, and a leading
  // slash would otherwise be silently swallowed by `join`.
  const decoded = decodeURIComponentSafe(requested);
  if (/(^|\/)\.\.(\/|$)/.test(decoded)) {
    sendJson(res, 403, { error: "Forbidden path" });
    return true;
  }
  // `normalize` collapses `..`; anything that escapes the root after that is rejected outright.
  const candidate = resolve(join(novncRoot(), normalize(decoded)));
  const root = resolve(novncRoot());
  if (candidate !== root && !candidate.startsWith(`${root}/`)) {
    sendJson(res, 403, { error: "Forbidden path" });
    return true;
  }

  // Lexical containment is not containment: a symlink inside the noVNC root can point anywhere.
  // Compare real paths, and only serve regular files (#107).
  let real: string | undefined;
  let outsideRoot = false;
  try {
    real = realpathSync(candidate);
    const realRoot = realpathSync(root);
    outsideRoot = real !== realRoot && !real.startsWith(`${realRoot}/`);
  } catch {
    real = undefined;
  }
  if (outsideRoot) {
    sendJson(res, 403, { error: "Forbidden path" });
    return true;
  }
  let resolvedFile: string | undefined;
  let fileSize = 0;
  let fileMtimeMs = 0;
  try {
    if (real !== undefined) {
      const stat = statSync(real);
      if (stat.isFile()) {
        resolvedFile = real;
        fileSize = stat.size;
        fileMtimeMs = stat.mtimeMs;
      }
    }
  } catch {
    resolvedFile = undefined;
  }
  if (resolvedFile === undefined) {
    sendJson(res, 404, { error: "Not found" });
    return true;
  }

  const contentType = CONTENT_TYPES[extname(resolvedFile).toLowerCase()];
  if (contentType === undefined) {
    sendJson(res, 415, { error: "Unsupported file type" });
    return true;
  }

  // The noVNC client is ~1.7 MB of JS/CSS/HTML, and this route used to serve all of it uncompressed
  // with no validator on every desktop open (#139 review). `no-cache` still forces revalidation, but
  // revalidation is now a 304 instead of the whole file, and text assets arrive gzipped once.
  const etag = `W/"${fileSize.toString(16)}-${Math.trunc(fileMtimeMs).toString(16)}"`;
  const headers: Record<string, string> = {
    "content-type": contentType,
    "cache-control": "no-cache",
    vary: "Accept-Encoding",
    etag,
  };
  if (etagMatches(req.headers["if-none-match"], etag)) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }

  const headOnly = req.method === "HEAD";
  const body = readFileSync(resolvedFile);
  if (COMPRESSIBLE_TYPES.has(contentType) && acceptsGzip(req.headers["accept-encoding"])) {
    const gzipped = gzipSync(body);
    res.writeHead(200, {
      ...headers,
      "content-encoding": "gzip",
      "content-length": String(gzipped.length),
    });
    res.end(headOnly ? undefined : gzipped);
    return true;
  }
  res.writeHead(200, { ...headers, "content-length": String(body.length) });
  res.end(headOnly ? undefined : body);
  return true;
}

type UpgradeSocket = Duplex & { setNoDelay?: (on: boolean) => void; destroyed: boolean };

export type DesktopSocketProxy = {
  /** Handle an HTTP `upgrade`; returns true when the request was ours. */
  handleUpgrade(req: IncomingMessage, socket: UpgradeSocket, head: Buffer): boolean;
  /** Live desktop tunnels, for the dashboard's status line and tests. */
  activeCount(): number;
  close(): void;
};

export function createDesktopSocketProxy(options: {
  dataDir: string;
  log?: (line: string) => void;
}): DesktopSocketProxy {
  const sockets = new Set<UpgradeSocket>();
  const log = options.log ?? (() => {});
  // A browser retries a dead display every couple of seconds; log the transition, not the retries.
  let downLogged = false;

  function reject(socket: UpgradeSocket, status: string): void {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }

  /**
   * Refuse with a reason the browser can show (#271). A bare `502` with no body reaches the owner as
   * "failed to connect to server" — the one message that names neither the port, the cause, nor what
   * to do about it, for a failure the proxy had already diagnosed.
   */
  function rejectWithBody(socket: UpgradeSocket, status: string, message: string): void {
    const body = JSON.stringify({ error: message });
    socket.end(
      [
        `HTTP/1.1 ${status}`,
        "Connection: close",
        "Content-Type: application/json",
        `Content-Length: ${String(Buffer.byteLength(body))}`,
        "",
        body,
      ].join("\r\n"),
    );
    socket.destroy();
  }

  return {
    handleUpgrade(req, socket, head) {
      const path = (req.url ?? "").split("?")[0];
      if (path !== WEBSOCKET_PATH) return false;

      const key = req.headers["sec-websocket-key"];
      const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
      if (upgrade !== "websocket" || typeof key !== "string" || key.trim() === "") {
        reject(socket, "400 Bad Request");
        return true;
      }
      if (sockets.size >= MAX_DESKTOP_SOCKETS) {
        reject(socket, "503 Service Unavailable");
        return true;
      }
      // Reserve the slot before dialling out: adding it inside `connect` let concurrent upgrades
      // all pass the check above and blow past MAX_DESKTOP_SOCKETS (#107).
      sockets.add(socket);
      let upgraded = false;

      const port = resolveVncPort(options.dataDir);
      const upstream = connect(port, "127.0.0.1");
      upstream.setNoDelay(true);
      socket.setNoDelay?.(true);

      upstream.on("connect", () => {
        upgraded = true;
        downLogged = false;
        const accept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
        socket.write(
          [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Accept: ${accept}`,
            "\r\n",
          ].join("\r\n"),
        );
        // A WebSocket is framed, not a byte pipe: the client masks every frame, so the payload must
        // be unwrapped before it reaches the VNC server and re-framed on the way back.
        // Backpressure (#107): a full socket buffer pauses the other side instead of growing
        // unbounded in memory — a 1080p screenshot is easily tens of megabytes.
        const writeToClient = (payload: Buffer) => {
          if (socket.destroyed) return;
          if (!socket.write(encodeFrame(OPCODE_BINARY, payload))) {
            upstream.pause();
            socket.once("drain", () => {
              if (!upstream.destroyed) upstream.resume();
            });
          }
        };
        const parser = createFrameParser({
          onData: (payload) => {
            if (upstream.destroyed) return;
            if (!upstream.write(payload)) {
              socket.pause();
              upstream.once("drain", () => {
                if (!socket.destroyed) socket.resume();
              });
            }
          },
          onClose: () => {
            if (!socket.destroyed) socket.write(encodeFrame(OPCODE_CLOSE, Buffer.alloc(0)));
            closeBoth("client sent close");
          },
          onPong: (payload) => {
            if (!socket.destroyed) socket.write(encodeFrame(0xa, payload));
          },
        });
        upstream.on("data", writeToClient);
        socket.on("data", (chunk: Buffer) => {
          if (!parser(chunk)) closeBoth("protocol error");
        });
        // Bytes that arrived in the same packet as the upgrade request belong to the stream.
        if (head.length > 0 && !parser(head)) {
          closeBoth("protocol error in handshake tail");
          return;
        }
        log(`[desktop] websocket tunnel open to 127.0.0.1:${String(port)}`);
      });

      const closeBoth = (reason: string) => {
        if (sockets.delete(socket)) log(`[desktop] websocket tunnel closed (${reason})`);
        socket.destroy();
        upstream.destroy();
      };
      upstream.on("error", (err) => {
        log(`[desktop] upstream error: ${String(err)}`);
        // After `101 Switching Protocols` the connection is a WebSocket: writing an HTTP status
        // line now would be garbage the client cannot parse. Tear the tunnel down instead (#107).
        if (upgraded) {
          closeBoth("upstream error");
          return;
        }
        if (!socket.destroyed) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EHOSTUNREACH") {
            if (!downLogged) {
              log(
                `[desktop] display is not listening on 127.0.0.1:${String(port)} (${String(code)}); noVNC cannot connect until the desktop starts`,
              );
              downLogged = true;
            }
            rejectWithBody(
              socket,
              "503 Service Unavailable",
              `the desktop display is not running on 127.0.0.1:${String(port)} (${String(code)}) — ` +
                "ask the agent to start it (desktop_input start) or set desktop.startOnBoot",
            );
          } else {
            reject(socket, "502 Bad Gateway");
          }
        }
        sockets.delete(socket);
      });
      socket.on("error", () => closeBoth("client error"));
      socket.on("close", () => closeBoth("client closed"));
      upstream.on("close", () => closeBoth("upstream closed"));
      return true;
    },
    activeCount() {
      return sockets.size;
    },
    close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    },
  };
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
