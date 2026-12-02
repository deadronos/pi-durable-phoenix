import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { describe, it } from "node:test";
import { createSseWriter } from "../src/sse-writer.ts";

class FakeResponse {
  frames: string[] = [];
  writableEnded = false;
  /** Mirrors `res.write()` returning false once the socket's high-water mark is reached. */
  acceptsWrites = true;
  private listeners = new Map<string, Array<() => void>>();

  write(chunk: string): boolean {
    this.frames.push(chunk);
    return this.acceptsWrites;
  }

  on(event: string, listener: () => void): this {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
    return this;
  }

  emit(event: string): void {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }

  asResponse(): ServerResponse {
    return this as unknown as ServerResponse;
  }
}

describe("SSE writer respects backpressure (#118)", () => {
  it("writes the same framing as before when the socket accepts writes", () => {
    const res = new FakeResponse();
    const writer = createSseWriter(res.asResponse());
    writer.event("status", { n: 1 });
    writer.event("log", { line: "hello", ts: 5 });
    writer.comment("keepalive");

    assert.deepEqual(res.frames, [
      'event: status\ndata: {"n":1}\n\n',
      'event: log\ndata: {"line":"hello","ts":5}\n\n',
      ": keepalive\n\n",
    ]);
    assert.equal(writer.droppedEvents, 0);
  });

  it("stops writing while congested, coalesces status, and resumes on drain", () => {
    const res = new FakeResponse();
    const writer = createSseWriter(res.asResponse(), { maxQueuedEvents: 10 });
    res.acceptsWrites = false;

    writer.event("status", { n: 2 }); // accepted by the buffer, but reports congestion
    writer.event("status", { n: 3 });
    writer.event("status", { n: 4 });
    writer.event("log", { line: "during congestion" });

    // Nothing further reached the socket: only the first status was handed to `write`.
    assert.deepEqual(res.frames, ['event: status\ndata: {"n":2}\n\n']);
    assert.equal(writer.droppedEvents, 1, "the pending snapshot was superseded by a newer one");

    res.acceptsWrites = true;
    res.emit("drain");

    // Coalesced: one status frame, the newest one, after the queued log line.
    assert.deepEqual(res.frames.slice(1), [
      'event: log\ndata: {"line":"during congestion"}\n\n',
      'event: status\ndata: {"n":4}\n\n',
    ]);
  });

  it("bounds the pending queue and drops the oldest events", () => {
    const res = new FakeResponse();
    const writer = createSseWriter(res.asResponse(), { maxQueuedEvents: 4 });
    res.acceptsWrites = false;
    writer.event("status", { n: 0 });
    for (let index = 0; index < 10; index += 1) writer.event("log", { line: `line-${index}` });
    res.acceptsWrites = true;
    res.emit("drain");

    const logs = res.frames.filter((frame) => frame.startsWith("event: log"));
    assert.equal(logs.length, 4);
    assert.deepEqual(
      logs.map((frame) => JSON.parse(frame.split("data: ")[1] ?? "{}").line),
      ["line-6", "line-7", "line-8", "line-9"],
    );
    assert.equal(writer.droppedEvents, 6);
  });

  it("stops writing after the response closes", () => {
    const res = new FakeResponse();
    const writer = createSseWriter(res.asResponse());
    writer.event("status", { n: 1 });
    res.emit("close");
    writer.event("status", { n: 2 });
    writer.event("log", { line: "late" });
    assert.equal(res.frames.length, 1);
  });
});
