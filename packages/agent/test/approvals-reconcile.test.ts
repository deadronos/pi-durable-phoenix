import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, TaskGraph } from "@earendil-works/pi-durable";
import { ApprovalManager, ApprovalSignal } from "../src/approvals.ts";

/**
 * `ApprovalManager.reconcile()` is serialised through `reconciling`/`reconcileRequested` (#117). The
 * review of #138 found the logic correct but completely untested, so these tests drive it through the
 * public surface with a fake harness: no real task graph, no sleeps, and a hand-driven clock.
 */

type PendingRecord = {
  requestId: string;
  taskId: unknown;
  signalKey: string;
  toolName: string;
  summary: string;
  expiresAt: number;
  createdAt: number;
  notified: boolean;
};

function record(requestId: string, taskId: number): PendingRecord {
  return {
    requestId,
    taskId,
    signalKey: `sig-${requestId}`,
    toolName: "bash",
    summary: `bash: ${requestId}`,
    expiresAt: 9_000,
    createdAt: 1_000,
    notified: false,
  };
}

function sleepingTask(id: number, requestId: string) {
  return {
    id,
    kind: "ToolTask",
    conversationId: "main",
    background: false,
    abortRequested: false,
    state: {
      status: "sleeping",
      phase: "approval",
      signals: [{ signal: ApprovalSignal.name, key: `sig-${requestId}` }],
    },
    conversations: [],
  };
}

function graphOf(...tasks: ReturnType<typeof sleepingTask>[]): TaskGraph {
  return {
    tasks: Object.fromEntries(tasks.map((task) => [String(task.id), task])),
  } as unknown as TaskGraph;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fakeHarness(options: { failFirstSnapshot?: boolean } = {}) {
  const state = {
    /** The durable approvals document, as `snapshot()` returns it. */
    doc: { pending: {} as Record<string, PendingRecord> },
    snapshots: 0,
    commits: 0,
    failNextSnapshot: options.failFirstSnapshot === true,
    gateFirstSnapshot: false,
  };
  const gate = deferred();
  let listener:
    | ((call: { kind: "value"; value: TaskGraph }, context: unknown) => Promise<void>)
    | undefined;

  const watch = {
    value: graphOf(),
    start: (callback: typeof listener) => {
      listener = callback;
    },
    stop: async () => ({ kind: "stopped" as const }),
    closed: Promise.resolve({ kind: "stopped" as const }),
  };

  const harness = {
    watchTaskGraph: async () => watch,
    snapshot: async () => {
      state.snapshots += 1;
      if (state.gateFirstSnapshot) {
        state.gateFirstSnapshot = false;
        await gate.promise;
      }
      if (state.failNextSnapshot) {
        state.failNextSnapshot = false;
        throw new Error("snapshot exploded");
      }
      // A snapshot is a value: what a pass reads must not change under it while it is in flight.
      return {
        pending: Object.fromEntries(
          Object.entries(state.doc.pending).map(([id, entry]) => [id, { ...entry }]),
        ),
      };
    },
    commit: async (
      fn: (tx: { doc: () => Promise<{ pending: Record<string, PendingRecord> }> }) => unknown,
    ) => {
      state.commits += 1;
      return await fn({ doc: async () => state.doc });
    },
  };

  return {
    state,
    gate,
    watch,
    harness: harness as unknown as Harness,
    /** Deliver a graph update the way the task-graph watch does. */
    async push(value: TaskGraph) {
      watch.value = value;
      await listener?.({ kind: "value", value }, BACKGROUND_CONTEXT);
    },
  };
}

/** Event-loop turns, not clock time: no `sleep` on the injected clock, no wall-clock waiting. */
async function settle(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  assert.fail(`timed out waiting for ${label}`);
}

describe("approval reconcile serialisation (#117)", () => {
  it("delivers a request that arrives during a running pass, exactly once", async () => {
    const f = fakeHarness();
    f.state.gateFirstSnapshot = true;
    const delivered: string[] = [];
    const manager = new ApprovalManager(
      () => f.harness,
      () => 1_000,
    );
    manager.setHandler(async (request) => {
      delivered.push(request.requestId);
    });
    try {
      f.state.doc.pending.r1 = record("r1", 1);
      f.watch.value = graphOf(sleepingTask(1, "r1"));
      await manager.start();
      await settle(() => f.state.snapshots === 1, "the first pass to start");
      assert.equal(delivered.length, 0, "the first pass is still waiting on its snapshot");

      // A second request and two graph changes land while that pass is in flight.
      f.state.doc.pending.r2 = record("r2", 2);
      await f.push(graphOf(sleepingTask(1, "r1"), sleepingTask(2, "r2")));
      await f.push(graphOf(sleepingTask(1, "r1"), sleepingTask(2, "r2")));
      f.gate.resolve();

      await settle(() => delivered.length === 2, "both requests to be delivered");
      assert.deepEqual(delivered.toSorted(), ["r1", "r2"]);
      assert.equal(delivered.filter((id) => id === "r1").length, 1, "no duplicate notification");
      assert.equal(delivered.filter((id) => id === "r2").length, 1);
      assert.ok(f.state.snapshots >= 2, "the queued refresh ran a second pass");
      assert.deepEqual(
        manager
          .listPending()
          .map((entry) => entry.requestId)
          .toSorted(),
        ["r1", "r2"],
      );
    } finally {
      await manager.stop();
    }
  });

  it("survives a throwing pass and resumes on the next graph change without deadlocking", async () => {
    const f = fakeHarness({ failFirstSnapshot: true });
    const delivered: string[] = [];
    const manager = new ApprovalManager(
      () => f.harness,
      () => 1_000,
    );
    manager.setHandler(async (request) => {
      delivered.push(request.requestId);
    });
    const reported: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      reported.push(args.map(String).join(" "));
    };
    try {
      f.state.doc.pending.r1 = record("r1", 1);
      f.watch.value = graphOf(sleepingTask(1, "r1"));
      await manager.start();
      await settle(() => reported.length > 0, "the failure to be reported");
      assert.equal(delivered.length, 0, "the failed pass delivered nothing");
      assert.match(reported[0] ?? "", /Failed to reconcile approval notifications/);

      // `reconciling` was reset in the same tick as the failure, so the next graph change drains.
      await f.push(graphOf(sleepingTask(1, "r1")));
      await settle(() => delivered.includes("r1"), "the retry to deliver r1");

      // And the manager still works afterwards: no deadlock, no stuck `reconciling`.
      f.state.doc.pending.r2 = record("r2", 2);
      await f.push(graphOf(sleepingTask(1, "r1"), sleepingTask(2, "r2")));
      await settle(() => delivered.includes("r2"), "a later request to be delivered");
      assert.deepEqual(delivered.toSorted(), ["r1", "r2"]);
    } finally {
      console.error = originalError;
      await manager.stop();
    }
  });

  it("drops stale entries once, no matter how many passes run", async () => {
    const f = fakeHarness();
    const delivered: string[] = [];
    const manager = new ApprovalManager(
      () => f.harness,
      () => 1_000,
    );
    manager.setHandler(async (request) => {
      delivered.push(request.requestId);
    });
    try {
      f.state.doc.pending.dead = record("dead", 3); // not in the graph
      f.state.doc.pending.expired = { ...record("expired", 1), expiresAt: 500 };
      f.watch.value = graphOf(sleepingTask(1, "expired"));
      await manager.start();
      await settle(() => Object.keys(f.state.doc.pending).length === 0, "the stale entries to go");

      // Repeated passes must not resurrect or re-delete anything.
      await f.push(graphOf(sleepingTask(1, "expired")));
      await f.push(graphOf());
      assert.equal(delivered.length, 0);
      assert.deepEqual(f.state.doc.pending, {});
      assert.equal(manager.listPending().length, 0);
    } finally {
      await manager.stop();
    }
  });
});
