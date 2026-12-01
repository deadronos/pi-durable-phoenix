import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createDesktopSocketProxy } from "../src/desktop-proxy.ts";
import {
  createFrameParser,
  encodeFrame,
  encodeMaskedFrame,
  OPCODE_BINARY,
} from "../src/websocket-frames.ts";

describe("WebSocket framing (#89 regression)", () => {
  it("unmasks client frames, including fragmented chunks", () => {
    const seen: string[] = [];
    const parser = createFrameParser({
      onData: (payload) => seen.push(payload.toString("latin1")),
      onClose: () => undefined,
      onPong: () => undefined,
    });
    const frame = encodeMaskedFrame(OPCODE_BINARY, Buffer.from("RFB 003.008\n"));
    // Feed it one byte at a time: a parser that assumes whole frames must fail here.
    for (const byte of frame) assert.equal(parser(Buffer.from([byte])), true);
    assert.deepEqual(seen, ["RFB 003.008\n"]);
  });

  it("answers a masked ping with a pong and stops on close", () => {
    const pongs: string[] = [];
    let closed = false;
    const parser = createFrameParser({
      onData: () => undefined,
      onClose: () => {
        closed = true;
      },
      onPong: (payload) => pongs.push(payload.toString("latin1")),
    });
    assert.equal(parser(encodeMaskedFrame(0x9, Buffer.from("hi"))), true);
    assert.deepEqual(pongs, ["hi"]);
    assert.equal(parser(encodeMaskedFrame(0x8, Buffer.alloc(0))), false);
    assert.equal(closed, true);
  });

  it("rejects an unmasked client frame and reserved bits", () => {
    const parser = createFrameParser({
      onData: () => undefined,
      onClose: () => undefined,
      onPong: () => undefined,
    });
    // Unmasked binary frame: not something a browser sends.
    assert.equal(parser(Buffer.from([0x82, 0x03, 0x41, 0x42, 0x43])), false);
    const reserved = createFrameParser({
      onData: () => undefined,
      onClose: () => undefined,
      onPong: () => undefined,
    });
    assert.equal(reserved(Buffer.from([0xc2, 0x80, 0x00, 0x00, 0x00, 0x00])), false);
  });

  it("encodes server frames for small, medium and large payloads", () => {
    for (const size of [3, 200, 70_000]) {
      const payload = Buffer.alloc(size, 0x41);
      const frame = encodeFrame(OPCODE_BINARY, payload);
      assert.equal(frame[0], 0x82, "FIN + binary");
      const lengthMarker = frame[1] as number;
      if (size < 126) {
        assert.equal(lengthMarker, size);
        assert.equal(frame.length, 2 + size);
      } else if (size < 65_536) {
        assert.equal(lengthMarker, 126);
        assert.equal(frame.readUInt16BE(2), size);
      } else {
        assert.equal(lengthMarker, 127);
        assert.equal(Number(frame.readBigUInt64BE(2)), size);
      }
      assert.equal((lengthMarker & 0x80) === 0, true, "server frames are never masked");
    }
  });
});

describe("noVNC talks RFB through the dashboard (#89 end-to-end)", () => {
  let vnc: ReturnType<typeof createTcpServer>;
  let dashboard: ReturnType<typeof createHttpServer>;
  let dashboardPort = 0;
  let proxy: ReturnType<typeof createDesktopSocketProxy>;
  let dataDir = "";
  const vncSockets = new Set<Socket>();

  before(async () => {
    // A minimal RFB server: version exchange, then it offers only VNC auth (type 2).
    vnc = createTcpServer((socket) => {
      vncSockets.add(socket);
      socket.on("close", () => vncSockets.delete(socket));
      socket.write("RFB 003.008\n");
      let stage = 0;
      socket.on("data", (chunk) => {
        if (stage === 0) {
          stage = 1;
          // security types: count=1, type 2 (VNC authentication)
          socket.write(Buffer.from([1, 2]));
          return;
        }
        socket.write(chunk);
      });
    });
    await new Promise<void>((resolve) => vnc.listen(0, "127.0.0.1", resolve));
    const vncPort = (vnc.address() as { port: number }).port;

    dataDir = mkdtempSync(join(tmpdir(), "phoenix-novnc-e2e-"));
    writeFileSync(
      join(dataDir, "phoenix.config.json"),
      JSON.stringify({ desktop: { vnc: { port: vncPort } } }),
    );

    proxy = createDesktopSocketProxy({ dataDir });
    dashboard = createHttpServer((_req, res) => {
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
    proxy.close();
    dashboard.closeAllConnections();
    for (const socket of vncSockets) socket.destroy();
    vncSockets.clear();
    await new Promise<void>((resolve) => dashboard.close(() => resolve()));
    await new Promise<void>((resolve) => vnc.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("completes the RFB version exchange and receives the security types as frames", async () => {
    const result = await new Promise<{ banner: string; types: number[] }>((resolve, reject) => {
      const socket = connect(dashboardPort, "127.0.0.1");
      const received: Buffer[] = [];
      let sentVersion = false;
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("timeout waiting for the security types"));
      }, 5_000);

      // Parsing *server* frames: they are never masked, unlike what a browser sends.
      const parser = createFrameParser(
        {
          onData: (payload) => {
            received.push(payload);
            const text = Buffer.concat(received).toString("latin1");
            if (!sentVersion && text.includes("RFB 003.008")) {
              sentVersion = true;
              // What noVNC sends: the client version, framed and masked.
              socket.write(encodeMaskedFrame(OPCODE_BINARY, Buffer.from("RFB 003.008\n")));
              return;
            }
            if (sentVersion && Buffer.concat(received).length >= 12 + 2) {
              const all = Buffer.concat(received);
              const count = all[12] as number;
              const types = [...all.subarray(13, 13 + count)];
              clearTimeout(timer);
              socket.destroy();
              resolve({ banner: all.toString("latin1", 0, 12).trim(), types });
            }
          },
          onClose: () => undefined,
          onPong: () => undefined,
        },
        { requireMask: false },
      );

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
      socket.on("data", (chunk: Buffer) => {
        // Strip the 101 response before feeding the frame parser.
        const text = chunk.toString("latin1");
        const end = text.indexOf("\r\n\r\n");
        const body = end >= 0 ? chunk.subarray(end + 4) : chunk;
        if (body.length > 0 && !parser(body)) {
          socket.destroy();
        }
      });
      socket.on("error", reject);
    });

    assert.equal(result.banner, "RFB 003.008");
    assert.deepEqual(result.types, [2], "the password prompt depends on VNC auth being offered");
  });
});
