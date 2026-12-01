import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { extname, join, normalize, resolve } from "node:path";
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
  if (!url.pathname.startsWith(DESKTOP_PREFIX)) return false;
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

  let isFile = false;
  try {
    isFile = statSync(candidate).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    sendJson(res, 404, { error: "Not found" });
    return true;
  }

  const contentType = CONTENT_TYPES[extname(candidate).toLowerCase()];
  if (contentType === undefined) {
    sendJson(res, 415, { error: "Unsupported file type" });
    return true;
  }

  res.writeHead(200, { "content-type": contentType, "cache-control": "no-cache" });
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
  res.end(readFileSync(candidate));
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

  function reject(socket: UpgradeSocket, status: string): void {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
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

      const port = resolveVncPort(options.dataDir);
      const upstream = connect(port, "127.0.0.1");
      upstream.setNoDelay(true);
      socket.setNoDelay?.(true);

      upstream.on("connect", () => {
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
        const writeToClient = (payload: Buffer) => {
          if (!socket.destroyed) socket.write(encodeFrame(OPCODE_BINARY, payload));
        };
        const parser = createFrameParser({
          onData: (payload) => {
            if (!upstream.destroyed) upstream.write(payload);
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
        sockets.add(socket);
        log(`[desktop] websocket tunnel open to 127.0.0.1:${String(port)}`);
      });

      const closeBoth = (reason: string) => {
        if (sockets.delete(socket)) log(`[desktop] websocket tunnel closed (${reason})`);
        socket.destroy();
        upstream.destroy();
      };
      upstream.on("error", (err) => {
        log(`[desktop] upstream error: ${String(err)}`);
        if (!socket.destroyed) reject(socket, "502 Bad Gateway");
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
