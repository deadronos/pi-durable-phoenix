import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createDesktopSocketProxy, handleDesktopStatic, novncRoot } from "../src/desktop-proxy.ts";

const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
};

function fakeRequest(url: string, method = "GET"): IncomingMessage {
  return { url, method, headers: {} } as unknown as IncomingMessage;
}

function captureResponse(): { res: ServerResponse; status: () => number; body: () => string } {
  let statusCode = 0;
  let payload = "";
  const res = {
    writeHead(code: number) {
      statusCode = code;
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) payload += chunk.toString();
    },
  } as unknown as ServerResponse;
  return { res, status: () => statusCode, body: () => payload };
}

describe("noVNC static serving (#89)", () => {
  let root: string;
  const previous = process.env.PHOENIX_NOVNC_DIR;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "phoenix-novnc-"));
    writeFileSync(join(root, "vnc.html"), "<html>noVNC</html>");
    writeFileSync(join(root, "app.js"), "console.log('novnc')");
    writeFileSync(join(root, "secret.txt"), "not served");
    mkdirSync(join(root, "core"), { recursive: true });
    writeFileSync(join(root, "core", "rfb.js"), "// rfb");
    process.env.PHOENIX_NOVNC_DIR = root;
  });

  after(() => {
    if (previous === undefined) delete process.env.PHOENIX_NOVNC_DIR;
    else process.env.PHOENIX_NOVNC_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });

  it("serves vnc.html at /desktop/ and the client assets beside it", () => {
    const index = captureResponse();
    assert.equal(
      handleDesktopStatic(
        fakeRequest("/desktop/"),
        index.res,
        new URL("http://h/desktop/"),
        sendJson,
      ),
      true,
    );
    assert.equal(index.status(), 200);
    assert.match(index.body(), /noVNC/);

    const script = captureResponse();
    handleDesktopStatic(
      fakeRequest("/desktop/core/rfb.js"),
      script.res,
      new URL("http://h/desktop/core/rfb.js"),
      sendJson,
    );
    assert.equal(script.status(), 200);
    assert.match(script.body(), /rfb/);
  });

  it("refuses traversal out of the noVNC root", () => {
    // `..%2f` survives WHATWG normalisation (the `/` stays encoded), so the handler must reject it.
    for (const path of ["/desktop/..%2f..%2fetc/passwd", "/desktop/..%2f..%2f..%2fetc/passwd"]) {
      const captured = captureResponse();
      handleDesktopStatic(fakeRequest(path), captured.res, new URL(`http://h${path}`), sendJson);
      assert.equal(captured.status(), 403, `${path} must not escape the root`);
      assert.doesNotMatch(captured.body(), /root:/);
    }
    // A literal `../../` (and `%2e%2e/`) is normalised away by the URL parser before any handler
    // sees it, so the request is simply not ours — the dashboard's own 404 answers it.
    for (const path of ["/desktop/../../etc/passwd", "/desktop/%2e%2e/%2e%2e/etc/passwd"]) {
      const normalised = new URL(`http://h${path}`);
      assert.equal(normalised.pathname, "/etc/passwd", `${path} normalises out of /desktop`);
      const captured = captureResponse();
      assert.equal(
        handleDesktopStatic(fakeRequest(normalised.pathname), captured.res, normalised, sendJson),
        false,
      );
    }
  });

  it("refuses file types it does not serve", () => {
    const captured = captureResponse();
    handleDesktopStatic(
      fakeRequest("/desktop/secret.txt"),
      captured.res,
      new URL("http://h/desktop/secret.txt"),
      sendJson,
    );
    assert.equal(captured.status(), 415);
  });

  it("answers a plain GET on the websocket path with 426", () => {
    const captured = captureResponse();
    handleDesktopStatic(
      fakeRequest("/desktop/websockify"),
      captured.res,
      new URL("http://h/desktop/websockify"),
      sendJson,
    );
    assert.equal(captured.status(), 426);
  });

  it("leaves unrelated paths to the dashboard router", () => {
    const captured = captureResponse();
    assert.equal(
      handleDesktopStatic(
        fakeRequest("/api/status"),
        captured.res,
        new URL("http://h/api/status"),
        sendJson,
      ),
      false,
    );
  });

  it("reports where it expects noVNC", () => {
    assert.equal(novncRoot(), root);
  });
});

describe("WebSocket to RFB proxy (#89)", () => {
  let vnc: ReturnType<typeof createTcpServer>;
  const vncSockets = new Set<import("node:net").Socket>();
  let vncPort = 0;
  let dashboard: ReturnType<typeof createHttpServer>;
  let dashboardPort = 0;
  let proxy: ReturnType<typeof createDesktopSocketProxy>;
  let dataDir = "";

  before(async () => {
    // A fake VNC server: greets like a real one and echoes what it receives.
    vnc = createTcpServer((socket) => {
      // `net.Server` has no `closeAllConnections`, so the sockets are tracked for teardown.
      vncSockets.add(socket);
      socket.on("close", () => vncSockets.delete(socket));
      socket.write("RFB 003.008\n");
      socket.on("data", (chunk) => socket.write(chunk));
    });
    await new Promise<void>((resolve) => vnc.listen(0, "127.0.0.1", resolve));
    vncPort = (vnc.address() as { port: number }).port;

    dataDir = mkdtempSync(join(tmpdir(), "phoenix-novnc-cfg-"));
    writeFileSync(
      join(dataDir, "phoenix.config.json"),
      JSON.stringify({ desktop: { vnc: { port: vncPort } } }),
    );

    proxy = createDesktopSocketProxy({ dataDir });
    dashboard = createHttpServer((req, res) => {
      res.writeHead(404);
      res.end();
    });
    dashboard.on("upgrade", (req, socket, head) => {
      if (proxy.handleUpgrade(req, socket, head)) return;
      socket.destroy();
    });
    await new Promise<void>((resolve) => dashboard.listen(0, "127.0.0.1", resolve));
    dashboardPort = (dashboard.address() as { port: number }).port;
  });

  after(async () => {
    // An upgraded socket is not tracked by `close()`, so without this the whole file hangs.
    proxy.close();
    dashboard.closeAllConnections();
    for (const socket of vncSockets) socket.destroy();
    vncSockets.clear();
    await new Promise<void>((resolve) => dashboard.close(() => resolve()));
    await new Promise<void>((resolve) => vnc.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("completes the handshake and tunnels the RFB banner through the dashboard", async () => {
    const payload = await new Promise<string>((resolve, reject) => {
      const socket = connect(dashboardPort, "127.0.0.1");
      let data = "";
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`timeout; received: ${data.slice(0, 200)}`));
      }, 5_000);
      socket.on("connect", () => {
        socket.write(
          [
            "GET /desktop/websockify HTTP/1.1",
            "Host: 127.0.0.1",
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version: 13",
            "",
            "",
          ].join("\r\n"),
        );
      });
      socket.on("data", (chunk) => {
        data += chunk.toString("latin1");
        if (data.includes("RFB 003.008")) {
          clearTimeout(timer);
          socket.destroy();
          resolve(data);
        }
      });
      socket.on("error", reject);
    });
    assert.match(
      payload,
      /HTTP\/1\.1 101 Switching Protocols/,
      "must upgrade, not answer with JSON",
    );
    assert.match(payload, /Sec-WebSocket-Accept: /, "the handshake needs the RFC 6455 accept key");
    assert.match(payload, /RFB 003\.008/, "the VNC greeting must reach the browser");
  });

  it("destroys an upgrade on any other path", async () => {
    const outcome = await new Promise<string>((resolve) => {
      const socket = connect(dashboardPort, "127.0.0.1");
      socket.on("connect", () => {
        socket.write(
          [
            "GET /api/control/v1/events HTTP/1.1",
            "Host: 127.0.0.1",
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Key: x",
            "",
            "",
          ].join("\r\n"),
        );
      });
      socket.on("data", (chunk) => resolve(chunk.toString("latin1").slice(0, 40)));
      socket.on("close", () => resolve("closed"));
      socket.on("error", () => resolve("error"));
      setTimeout(() => {
        socket.destroy();
        resolve("still-open");
      }, 1_000);
    });
    assert.doesNotMatch(outcome, /101 Switching Protocols/, "only /desktop/websockify may upgrade");
  });
});
