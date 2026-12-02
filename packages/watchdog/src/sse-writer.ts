import type { ServerResponse } from "node:http";

/**
 * A Server-Sent Events channel that respects `res.write()` backpressure (#118).
 *
 * The dashboard wrote every event straight into the response without looking at the return value, so
 * a slow client (a sleeping laptop, a phone on a bad connection, a paused tab) made Node buffer
 * without bound. Here:
 *
 * - `status` events are **coalesced**: a snapshot is full state, so only the newest one matters while
 *   the socket is congested.
 * - every other event is kept in a bounded FIFO (oldest dropped first), so the log tail cannot grow
 *   without limit.
 * - nothing is written while congested; the `drain` event resumes the queue.
 *
 * The SSE/JSON shapes are unchanged — this is the same `event: <name>\ndata: <json>` framing the
 * client already parses, only ordered and bounded differently under load.
 */
export interface SseWriter {
  /** `event: <name>` with a JSON payload. */
  event(eventName: string, data: unknown): void;
  /** A comment line, used for the 15 s keepalive (`: keepalive`). */
  comment(text: string): void;
  /** Events discarded because the client was not reading. */
  readonly droppedEvents: number;
}

export interface SseWriterOptions {
  /** Non-status events held while congested; the oldest are dropped beyond this. */
  maxQueuedEvents?: number;
}

export function createSseWriter(res: ServerResponse, options: SseWriterOptions = {}): SseWriter {
  const maxQueued = Math.max(1, options.maxQueuedEvents ?? 200);
  const queue: string[] = [];
  let pendingStatus: string | undefined;
  let congested = false;
  let closed = false;
  let droppedEvents = 0;

  const stopped = (): boolean => closed || res.writableEnded;

  function pump(): void {
    if (congested || stopped()) return;
    while (queue.length > 0) {
      const chunk = queue.shift() as string;
      if (!res.write(chunk)) {
        congested = true;
        return;
      }
    }
    if (pendingStatus !== undefined) {
      const chunk = pendingStatus;
      pendingStatus = undefined;
      if (!res.write(chunk)) congested = true;
    }
  }

  function enqueue(name: string, chunk: string): void {
    if (stopped()) return;
    if (name === "status") {
      // Newest snapshot wins: an older one carries no information the newer one lacks.
      if (pendingStatus !== undefined) droppedEvents += 1;
      pendingStatus = chunk;
      pump();
      return;
    }
    queue.push(chunk);
    if (queue.length > maxQueued) {
      queue.shift();
      droppedEvents += 1;
    }
    pump();
  }

  res.on("drain", () => {
    congested = false;
    pump();
  });
  const stop = (): void => {
    closed = true;
    queue.length = 0;
    pendingStatus = undefined;
  };
  res.on("close", stop);
  res.on("error", stop);

  return {
    event(eventName, data) {
      enqueue(eventName, `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    comment(text) {
      enqueue("comment", `: ${text}\n\n`);
    },
    get droppedEvents() {
      return droppedEvents;
    },
  };
}
