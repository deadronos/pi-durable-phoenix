/**
 * Minimal WebSocket framing for the desktop tunnel (#89).
 *
 * A WebSocket is not a byte pipe: the client **masks** every frame it sends, and both directions are
 * framed. Piping raw bytes to `x11vnc` therefore delivers frame headers to a server that expects RFB —
 * which is exactly the bug this file fixes: noVNC completed the handshake, then nothing worked, and it
 * never got far enough to be asked for a password.
 *
 * Only what a binary relay needs: text/binary/continuation payloads, ping→pong, close. No extensions,
 * no permessage-deflate, no fragmentation *of our own* output (each chunk becomes one frame).
 */

export const OPCODE_CONTINUATION = 0x0;
export const OPCODE_TEXT = 0x1;
export const OPCODE_BINARY = 0x2;
export const OPCODE_CLOSE = 0x8;
export const OPCODE_PING = 0x9;
export const OPCODE_PONG = 0xa;

export type FrameHandlers = {
  /** Payload of a text/binary/continuation frame, already unmasked. */
  onData: (payload: Buffer) => void;
  /** A close frame arrived (payload = status code + reason, possibly empty). */
  onClose: (payload: Buffer) => void;
  /** Send a control frame back (pong). */
  onPong: (payload: Buffer) => void;
};

/**
 * Incremental parser. The returned function may be called with arbitrary chunks, including partial
 * frames, and returns false when the stream is unusable (bad RSV bits, oversized or wrongly masked
 * frame) so the caller can close.
 *
 * `requireMask` defaults to true because the server side must reject unmasked client frames (RFC
 * 6455 §5.1). Set it to false when parsing *server* frames, which are never masked — the asymmetry is
 * the whole reason a naive byte pipe cannot work.
 */
export function createFrameParser(
  handlers: FrameHandlers,
  options: { requireMask?: boolean } = {},
): (chunk: Buffer) => boolean {
  const requireMask = options.requireMask ?? true;
  let buffer: Buffer = Buffer.alloc(0);

  return (chunk: Buffer): boolean => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const first = buffer[0] as number;
      const second = buffer[1] as number;
      const rsv = first & 0x70;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;

      if (rsv !== 0) return false;
      if (requireMask && !masked) return false;

      if (length === 126) {
        if (buffer.length < offset + 2) return true;
        length = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (length === 127) {
        if (buffer.length < offset + 8) return true;
        const big = buffer.readBigUInt64BE(offset);
        if (big > 16n * 1024n * 1024n) return false;
        length = Number(big);
        offset += 8;
      }

      if (buffer.length < offset + (masked ? 4 : 0) + length) return true;
      const maskKey = masked ? buffer.subarray(offset, offset + 4) : undefined;
      if (masked) offset += 4;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      if (maskKey !== undefined) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] = (payload[i] as number) ^ (maskKey[i % 4] as number);
        }
      }
      buffer = buffer.subarray(offset + length);

      if (opcode === OPCODE_CLOSE) {
        handlers.onClose(payload);
        return false;
      }
      if (opcode === OPCODE_PING) {
        handlers.onPong(payload);
        continue;
      }
      if (opcode === OPCODE_PONG) continue;
      if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY || opcode === OPCODE_CONTINUATION) {
        // Continuation frames are treated as data: RFB is a byte stream, so `fin` does not matter.
        if (payload.length > 0) handlers.onData(payload);
        continue;
      }
      return false;
    }
    return true;
  };
}

/** Server→client frame: unmasked, one frame per chunk. */
export function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

/** Test helper and the reference for what a browser sends: masked client frame. */
export function encodeMaskedFrame(opcode: number, payload: Buffer, maskKey?: Buffer): Buffer {
  const key = maskKey ?? Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) {
    masked[i] = (masked[i] as number) ^ (key[i % 4] as number);
  }
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | length]);
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, key, masked]);
}
