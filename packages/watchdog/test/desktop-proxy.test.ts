import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, type Duplex as NodeDuplex } from "node:stream";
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

  it("serves vnc.html at /desktop and /desktop/ and the client assets beside it", () => {
    const bare = captureResponse();
    assert.equal(
      handleDesktopStatic(fakeRequest("/desktop"), bare.res, new URL("http://h/desktop"), sendJson),
      true,
    );
    assert.equal(bare.status(), 200);
    assert.match(bare.body(), /noVNC/);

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

  it("leaves unrelated and sibling-prefix paths to the dashboard router", () => {
    for (const path of ["/api/status", "/desktop-foo", "/desktop-foo/vnc.html"]) {
      const captured = captureResponse();
      assert.equal(
        handleDesktopStatic(fakeRequest(path), captured.res, new URL(`http://h${path}`), sendJson),
        false,
        path,
      );
    }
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

type UpgradeSocketStub = NodeDuplex & { setNoDelay: (on: boolean) => void };

/** An in-memory stand-in for the socket a real `upgrade` hands us. */
function fakeUpgradeSocket(): { socket: UpgradeSocketStub; written: () => string } {
  const chunks: string[] = [];
  const socket = new Duplex({
    read() {
      // The proxy only ever writes to this end.
    },
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  (socket as unknown as { setNoDelay: (on: boolean) => void }).setNoDelay = () => {};
  // Record instead of terminating the stream: the proxy writes the handshake with `write` and
  // rejections with `end`, and the assertions are about what it tried to send.
  (socket as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => {
    if (typeof chunk === "string") chunks.push(chunk);
    else if (Buffer.isBuffer(chunk)) chunks.push(chunk.toString("latin1"));
    return true;
  };
  (socket as unknown as { end: (chunk?: unknown) => unknown }).end = (chunk?: unknown) => {
    if (typeof chunk === "string") chunks.push(chunk);
    return socket;
  };
  return { socket: socket as unknown as UpgradeSocketStub, written: () => chunks.join("") };
}

function upgradeRequest(): IncomingMessage {
  return {
    url: "/desktop/websockify",
    method: "GET",
    headers: { upgrade: "websocket", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" },
  } as unknown as IncomingMessage;
}

describe("noVNC socket-slot reservation (#107)", () => {
  it("reserves its slot synchronously, so a burst of upgrades cannot exceed the limit", async () => {
    // A VNC server that accepts and stays quiet: the old code added the socket inside the async
    // `connect` callback, so every upgrade in the same tick passed the size check.
    const quiet = createTcpServer(() => {});
    await new Promise<void>((resolve) => quiet.listen(0, "127.0.0.1", resolve));
    const dir = mkdtempSync(join(tmpdir(), "phoenix-slot-"));
    writeFileSync(
      join(dir, "phoenix.config.json"),
      JSON.stringify({ desktop: { vnc: { port: (quiet.address() as { port: number }).port } } }),
    );
    const proxy = createDesktopSocketProxy({ dataDir: dir });
    const stubs = Array.from({ length: 5 }, () => fakeUpgradeSocket());
    try {
      for (const stub of stubs) proxy.handleUpgrade(upgradeRequest(), stub.socket, Buffer.alloc(0));
      assert.equal(proxy.activeCount(), 4, "the fifth upgrade must not reserve a slot");
      assert.match(stubs[4]!.written(), /HTTP\/1\.1 503 Service Unavailable/);
      assert.equal(stubs[0]!.written(), "", "an accepted slot writes no HTTP rejection");
    } finally {
      proxy.close();
      for (const stub of stubs) stub.socket.destroy();
      await new Promise<void>((resolve) => quiet.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closes the tunnel instead of writing HTTP 502 after the upgrade", async () => {
    // The upstream accepts, the handshake completes, and only then does the upstream error.
    const flaky = createTcpServer((socket) => {
      socket.on("error", () => {});
      // Accept, then die — after the proxy has already answered 101.
      setTimeout(() => socket.destroy(new Error("upstream died")), 40);
    });
    await new Promise<void>((resolve) => flaky.listen(0, "127.0.0.1", resolve));
    const dir = mkdtempSync(join(tmpdir(), "phoenix-fail-"));
    writeFileSync(
      join(dir, "phoenix.config.json"),
      JSON.stringify({ desktop: { vnc: { port: (flaky.address() as { port: number }).port } } }),
    );
    const proxy = createDesktopSocketProxy({ dataDir: dir });
    const stub = fakeUpgradeSocket();
    try {
      proxy.handleUpgrade(upgradeRequest(), stub.socket, Buffer.alloc(0));
      await new Promise((resolve) => setTimeout(resolve, 150));
      const written = stub.written();
      assert.match(written, /101 Switching Protocols/, "the handshake must complete first");
      assert.doesNotMatch(written, /502 Bad Gateway/, "no HTTP status line after 101");
      assert.equal(proxy.activeCount(), 0);
    } finally {
      proxy.close();
      stub.socket.destroy();
      await new Promise<void>((resolve) => flaky.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a symlink that points out of the noVNC root", () => {
    const root = mkdtempSync(join(tmpdir(), "phoenix-novnc-link-"));
    const outside = mkdtempSync(join(tmpdir(), "phoenix-outside-"));
    const previous = process.env.PHOENIX_NOVNC_DIR;
    try {
      writeFileSync(join(root, "vnc.html"), "<html>noVNC</html>");
      writeFileSync(join(outside, "leak.js"), "stolen");
      symlinkSync(join(outside, "leak.js"), join(root, "leak.js"));
      process.env.PHOENIX_NOVNC_DIR = root;
      const captured = captureResponse();
      handleDesktopStatic(
        fakeRequest("/desktop/leak.js"),
        captured.res,
        new URL("http://h/desktop/leak.js"),
        sendJson,
      );
      assert.equal(captured.status(), 403);
      assert.doesNotMatch(captured.body(), /stolen/);
    } finally {
      if (previous === undefined) delete process.env.PHOENIX_NOVNC_DIR;
      else process.env.PHOENIX_NOVNC_DIR = previous;
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("dashboard explains a dead display (#271)", () => {
  it("answers 503 with the port and the remedy when nothing listens", async () => {
    // A port that is closed rather than a listener that is slow: pick one and stop it.
    const probe = createTcpServer(() => undefined);
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const deadPort = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const dir = mkdtempSync(join(tmpdir(), "phoenix-novnc-down-"));
    writeFileSync(
      join(dir, "phoenix.config.json"),
      JSON.stringify({ desktop: { vnc: { port: deadPort } } }),
    );
    const lines: string[] = [];
    const proxy = createDesktopSocketProxy({ dataDir: dir, log: (line) => lines.push(line) });
    const server = createHttpServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    server.on("upgrade", (req, socket, head) => {
      if (proxy.handleUpgrade(req, socket, head)) return;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const attempt = () =>
      new Promise<string>((resolve) => {
        const socket = connect(port, "127.0.0.1");
        let data = "";
        socket.on("data", (chunk) => (data += chunk.toString()));
        socket.on("close", () => resolve(data));
        socket.on("error", () => resolve(data));
        socket.write(
          [
            "GET /desktop/websockify HTTP/1.1",
            `Host: 127.0.0.1:${String(port)}`,
            "Connection: Upgrade",
            "Upgrade: websocket",
            "Sec-WebSocket-Version: 13",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "",
            "",
          ].join("\r\n"),
        );
      });

    try {
      const first = await attempt();
      assert.match(first, /^HTTP\/1\.1 503 Service Unavailable/);
      // The message is the whole point: it must name the port and both remedies.
      assert.match(first, new RegExp(String(deadPort)));
      assert.match(first, /desktop_input start/);
      assert.match(first, /startOnBoot/);
      assert.match(first, /content-type: application\/json/i);

      // A retrying browser must not fill the log: one line for the transition.
      await attempt();
      await attempt();
      const downLines = lines.filter((line) => line.includes("display is not listening"));
      assert.equal(downLines.length, 1, "one line per transition, not per retry");
    } finally {
      proxy.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
