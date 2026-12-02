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

/** RFC 6455 §5.5: a control frame's payload is at most 125 bytes and it is never fragmented. */
export const CONTROL_FRAME_MAX_PAYLOAD = 125;
const MAX_FRAME_BYTES = 16n * 1024n * 1024n;

function isControlOpcode(opcode: number): boolean {
  return (opcode & 0x8) !== 0;
}

function isValidUtf8(payload: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(payload);
    return true;
  } catch {
    return false;
  }
}

function isDataOpcode(opcode: number): boolean {
  return opcode === OPCODE_TEXT || opcode === OPCODE_BINARY || opcode === OPCODE_CONTINUATION;
}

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
 * frame, or a control frame that breaks RFC 6455 §5.5) so the caller can close.
 *
 * Received chunks are kept in a list and consumed with cursors. The previous implementation did
 * `Buffer.concat([buffer, chunk])` on every chunk, so a 16 MiB frame arriving in 64 KiB pieces copied
 * ~2 GiB to assemble 16 MiB (#118). Nothing is copied until a frame is complete, and a frame that
 * lives inside one chunk is never copied at all.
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
  // A cursor over the received chunks instead of `Array.shift()`: shifting a 16 000-element array
  // once per chunk is itself quadratic. `chunks` is compacted only when the dead prefix grows.
  const chunks: Buffer[] = [];
  let cursor = 0;
  let available = 0;

  function headChunk(): Buffer {
    return chunks[cursor] as Buffer;
  }

  function dropFirst(): void {
    cursor += 1;
    if (cursor === chunks.length) {
      chunks.length = 0;
      cursor = 0;
    } else if (cursor > 1024) {
      chunks.splice(0, cursor);
      cursor = 0;
    }
  }

  /** Non-destructive view of the next `length` bytes; only small header reads use this. */
  function peek(length: number): Buffer | undefined {
    if (available < length) return undefined;
    const head = headChunk();
    if (head.length >= length) return head.subarray(0, length);
    const parts: Buffer[] = [];
    let collected = 0;
    for (let index = cursor; index < chunks.length; index += 1) {
      const chunk = chunks[index] as Buffer;
      parts.push(chunk);
      collected += chunk.length;
      if (collected >= length) break;
    }
    return Buffer.concat(parts, collected).subarray(0, length);
  }

  /** Consume exactly `length` buffered bytes, copying once only when a frame spans chunks. */
  function take(length: number): Buffer {
    available -= length;
    const head = headChunk();
    if (head.length >= length) {
      if (head.length === length) dropFirst();
      else chunks[cursor] = head.subarray(length);
      return head.subarray(0, length);
    }
    const out = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length) {
      const next = headChunk();
      const need = length - written;
      if (next.length <= need) {
        next.copy(out, written);
        written += next.length;
        dropFirst();
      } else {
        next.copy(out, written, 0, need);
        written += need;
        chunks[cursor] = next.subarray(need);
      }
    }
    return out;
  }

  return (chunk: Buffer): boolean => {
    if (chunk.length > 0) {
      chunks.push(chunk);
      available += chunk.length;
    }
    while (available >= 2) {
      const header = peek(2) as Buffer;
      const first = header[0] as number;
      const second = header[1] as number;
      const fin = (first & 0x80) !== 0;
      const rsv = first & 0x70;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let headerLength = 2;

      if (rsv !== 0) return false;
      if (requireMask && !masked) return false;

      // RFC 6455 §5.2: the shortest length form must be used. A 3-byte payload in the 16-bit form is
      // malformed, and accepting it makes the parser disagree with anything strict on the other side.
      if (length === 126) {
        if (available < headerLength + 2) return true;
        length = (peek(4) as Buffer).readUInt16BE(2);
        headerLength += 2;
        if (length < 126) return false;
      } else if (length === 127) {
        if (available < headerLength + 8) return true;
        const big = (peek(10) as Buffer).readBigUInt64BE(2);
        if (big > MAX_FRAME_BYTES) return false;
        length = Number(big);
        headerLength += 8;
        if (length < 65_536) return false;
      }

      // RFC 6455 §5.5: control frames are at most 125 bytes and may never be fragmented. Rejecting
      // this before waiting for the payload also means a bogus 127-length control frame is refused
      // instead of parking the parser until 2^63 bytes arrive.
      if (isControlOpcode(opcode)) {
        if (opcode !== OPCODE_CLOSE && opcode !== OPCODE_PING && opcode !== OPCODE_PONG) {
          return false;
        }
        if (!fin || length > CONTROL_FRAME_MAX_PAYLOAD) return false;
      } else if (!isDataOpcode(opcode)) {
        return false;
      }

      const total = headerLength + (masked ? 4 : 0) + length;
      if (available < total) return true;

      take(headerLength);
      const maskKey = masked ? take(4) : undefined;
      const raw = length > 0 ? take(length) : Buffer.alloc(0);
      const payload = Buffer.allocUnsafe(raw.length);
      if (maskKey === undefined) {
        raw.copy(payload);
      } else {
        for (let i = 0; i < raw.length; i++) {
          payload[i] = (raw[i] as number) ^ (maskKey[i % 4] as number);
        }
      }

      if (opcode === OPCODE_CLOSE) {
        handlers.onClose(payload);
        return false;
      }
      if (opcode === OPCODE_PING) {
        handlers.onPong(payload);
        continue;
      }
      if (opcode === OPCODE_PONG) continue;
      // A complete text frame must be valid UTF-8 (RFC 6455 §8.1). Only the unfragmented case can be
      // checked without reassembly — a codepoint may span a fragment boundary — and noVNC only ever
      // sends binary, so this costs nothing on the real path.
      if (opcode === OPCODE_TEXT && fin && !isValidUtf8(payload)) return false;
      // Continuation frames are treated as data: RFB is a byte stream, so `fin` does not matter.
      if (payload.length > 0) handlers.onData(payload);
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
