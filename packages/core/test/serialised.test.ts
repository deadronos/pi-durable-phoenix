import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { serialised } from "../src/serialised.ts";

/** A task whose body parks until the test releases it, so overlap is observable. */
function gated(): {
  task: () => Promise<string>;
  release: (value: string) => void;
  overlaps: () => number;
} {
  let running = 0;
  let peak = 0;
  let release: ((value: string) => void) | undefined;
  const gate = new Promise<string>((resolve) => {
    release = resolve;
  });
  return {
    task: async () => {
      running += 1;
      peak = Math.max(peak, running);
      try {
        const value = await gate;
        return value;
      } finally {
        running -= 1;
      }
    },
    release: (value) => release?.(value),
    overlaps: () => peak,
  };
}

describe("serialised (#113 review)", () => {
  it("never runs two calls at once, and keeps the order", async () => {
    const order: string[] = [];
    let running = 0;
    let peak = 0;
    const flush = serialised(async () => {
      running += 1;
      peak = Math.max(peak, running);
      order.push(`start-${String(running)}`);
      await new Promise<void>((resolve) => setImmediate(resolve));
      order.push(`end-${String(running)}`);
      running -= 1;
    });
    await Promise.all([flush(), flush(), flush()]);
    assert.equal(peak, 1, "two overlapping flushes snapshot the same delta and double-count");
    assert.deepEqual(order, ["start-1", "end-1", "start-1", "end-1", "start-1", "end-1"]);
  });

  it("queues a call made while another is running instead of dropping it", async () => {
    // The close path depends on this: an early-return would silently skip the flush that matters.
    const { task, release, overlaps } = gated();
    const flush = serialised(task);
    const first = flush();
    const second = flush();
    release("done");
    assert.deepEqual(await Promise.all([first, second]), ["done", "done"]);
    assert.equal(overlaps(), 1, "the second call ran, after the first");
  });

  it("keeps going after a call fails", async () => {
    let calls = 0;
    const flush = serialised(async () => {
      calls += 1;
      if (calls === 1) throw new Error("commit failed");
    });
    await assert.rejects(flush(), /commit failed/);
    // A failed flush leaves the delta pending; the next pass must still run (and not inherit the
    // rejection through the shared tail).
    await flush();
    assert.equal(calls, 2);
  });
});
