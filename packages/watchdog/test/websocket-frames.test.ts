import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createDesktopSocketProxy } from "../src/desktop-proxy.ts";
import {
  CONTROL_FRAME_MAX_PAYLOAD,
  createFrameParser,
  encodeFrame,
  encodeMaskedFrame,
  OPCODE_BINARY,
  OPCODE_CLOSE,
  OPCODE_PING,
  OPCODE_TEXT,
} from "../src/websocket-frames.ts";

/** Clears the FIN bit of an encoded frame: the RFC 6455 §5.5 violation under test. */
function clearFin(frame: Buffer): Buffer {
  const copy = Buffer.from(frame);
  copy[0] = (copy[0] as number) & 0x7f;
  return copy;
}

/** Re-writes a masked frame's length field into the 16-bit or 64-bit form (RFC 6455 §5.2 violation). */
function withWideLength(frame: Buffer, form: 126 | 127): Buffer {
  const headerLength = form === 126 ? 2 : 8;
  const lengthField = Buffer.alloc(headerLength);
  if (form === 126) lengthField.writeUInt16BE(frame.length - 6, 0);
  else lengthField.writeBigUInt64BE(BigInt(frame.length - 6), 0);
  return Buffer.concat([
    Buffer.from([frame[0] as number, (frame[1] as number) | form]),
    lengthField,
    frame.subarray(2),
  ]);
}

/** Parses one frame in isolation and reports the handler calls it caused. */
function parseControlFrame(frame: Buffer): { usable: boolean; events: string[] } {
  const events: string[] = [];
  const parser = createFrameParser({
    onData: () => events.push("data"),
    onClose: () => events.push("close"),
    onPong: () => events.push("pong"),
  });
  return { usable: parser(frame), events };
}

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

  it("assembles a multi-chunk 16 MiB frame and delivers every byte once (#118)", () => {
    const payload = Buffer.alloc(16 * 1024 * 1024, 0x41);
    for (let offset = 0; offset < payload.length; offset += 4096) {
      payload[offset] = offset % 251;
    }
    const frame = encodeMaskedFrame(OPCODE_BINARY, payload);
    const hash = createHash("sha256");
    let received = 0;
    const parser = createFrameParser({
      onData: (chunk) => {
        hash.update(chunk);
        received += chunk.length;
      },
      onClose: () => undefined,
      onPong: () => undefined,
    });
    for (let offset = 0; offset < frame.length; offset += 64 * 1024) {
      assert.equal(parser(frame.subarray(offset, offset + 64 * 1024)), true);
    }
    assert.equal(received, payload.length);
    assert.equal(hash.digest("hex"), createHash("sha256").update(payload).digest("hex"));
  });

  it("does not copy the buffered prefix for every chunk of a large frame (#118)", () => {
    // The pre-#118 parser did `Buffer.concat([buffer, chunk])` per chunk, so 16 MiB in 1 KiB pieces
    // copied ~137 GiB (measured here: 4.8 s against the pre-#118 parser, 674 ms with 8 KiB pieces). The chunk-list
    // parser copies once, when the frame is complete; the bound is loose enough for a slow runner.
    const payload = Buffer.alloc(16 * 1024 * 1024, 0x37);
    const frame = encodeMaskedFrame(OPCODE_BINARY, payload);
    let received = 0;
    const parser = createFrameParser({
      onData: (chunk) => {
        received += chunk.length;
      },
      onClose: () => undefined,
      onPong: () => undefined,
    });
    const startedAt = performance.now();
    for (let offset = 0; offset < frame.length; offset += 1024) {
      assert.equal(parser(frame.subarray(offset, offset + 1024)), true);
    }
    const elapsedMs = performance.now() - startedAt;
    assert.equal(received, payload.length);
    assert.ok(elapsedMs < 2_000, `16 MiB frame in 1 KiB chunks took ${elapsedMs.toFixed(0)}ms`);
  });

  it("rejects control frames that break RFC 6455 §5.5", () => {
    // A fragmented (FIN=0) ping is illegal.
    assert.deepEqual(
      parseControlFrame(clearFin(encodeMaskedFrame(OPCODE_PING, Buffer.from("hi")))),
      {
        usable: false,
        events: [],
      },
    );
    // A fragmented close is illegal.
    assert.deepEqual(
      parseControlFrame(clearFin(encodeMaskedFrame(OPCODE_CLOSE, Buffer.alloc(0)))),
      {
        usable: false,
        events: [],
      },
    );
    // Control payloads above 125 bytes are illegal — including the 16-bit length form.
    assert.deepEqual(
      parseControlFrame(
        encodeMaskedFrame(OPCODE_PING, Buffer.alloc(CONTROL_FRAME_MAX_PAYLOAD + 1)),
      ),
      { usable: false, events: [] },
    );
    assert.deepEqual(
      parseControlFrame(
        encodeMaskedFrame(OPCODE_CLOSE, Buffer.alloc(CONTROL_FRAME_MAX_PAYLOAD + 1)),
      ),
      { usable: false, events: [] },
    );
    // An unknown control opcode (0xB) is rejected rather than treated as data.
    assert.deepEqual(parseControlFrame(encodeMaskedFrame(0xb, Buffer.from("x"))), {
      usable: false,
      events: [],
    });
    // 125 bytes is the legal maximum and must still be accepted.
    assert.deepEqual(
      parseControlFrame(encodeMaskedFrame(OPCODE_PING, Buffer.alloc(CONTROL_FRAME_MAX_PAYLOAD))),
      {
        usable: true,
        events: ["pong"],
      },
    );
  });
});

describe("WebSocket frame strictness (#139 review)", () => {
  it("rejects a non-minimal length encoding", () => {
    // A 3-byte payload written in the 16-bit form: legal bytes, illegal framing.
    const small = encodeMaskedFrame(OPCODE_BINARY, Buffer.from("abc"));
    assert.deepEqual(parseControlFrame(withWideLength(small, 126)), { usable: false, events: [] });
    // The 64-bit form for a payload that fits in 16 bits is the same violation.
    const medium = encodeMaskedFrame(OPCODE_BINARY, Buffer.alloc(1_000));
    assert.deepEqual(parseControlFrame(withWideLength(medium, 127)), { usable: false, events: [] });
    // The minimal forms are still accepted: 200 bytes really does need the 16-bit form.
    const legal = encodeMaskedFrame(OPCODE_BINARY, Buffer.alloc(200));
    assert.deepEqual(parseControlFrame(withWideLength(legal, 126)), {
      usable: true,
      events: ["data"],
    });
  });

  it("validates UTF-8 in a complete text frame only", () => {
    const invalid = Buffer.from([0xff, 0xfe, 0x61]);
    assert.deepEqual(parseControlFrame(encodeMaskedFrame(OPCODE_TEXT, invalid)), {
      usable: false,
      events: [],
    });
    // A codepoint may span a fragment boundary, so a fragmented text frame is not validated —
    // documented, and unreachable from noVNC (binary only).
    assert.deepEqual(parseControlFrame(clearFin(encodeMaskedFrame(OPCODE_TEXT, invalid))), {
      usable: true,
      events: ["data"],
    });
    const valid = Buffer.from("Grüße", "utf8");
    assert.deepEqual(parseControlFrame(encodeMaskedFrame(OPCODE_TEXT, valid)), {
      usable: true,
      events: ["data"],
    });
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
