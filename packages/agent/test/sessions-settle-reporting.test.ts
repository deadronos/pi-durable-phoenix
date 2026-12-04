import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type RunningTask,
  type TaskId,
  type TaskRuntime,
} from "@earendil-works/pi-durable";
import { MAIN_SESSION_KEY, type SessionRecord } from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";
import { createSubagentTask, type SubagentTaskInput } from "../src/sessions.ts";
import {
  boundReportSummary,
  SUBAGENT_REPLY_CONTRACT,
  SUBAGENT_REPORT_SUMMARY_CHARS,
} from "../src/sessions/reports.ts";
import { SessionLeaseDoc, SessionsDoc, SubagentReportsDoc } from "../src/sessions/state.ts";
import { makeTempConfig } from "./sessions-test-support.ts";

type AfterRunCheckpoint = { phase: "run" } | { phase: "afterRun"; key: string };
type AfterRunTask = RunningTask<SubagentTaskInput, AfterRunCheckpoint, null>;
type AfterRunRuntime = TaskRuntime<SubagentTaskInput, AfterRunCheckpoint, null, object>;
type AfterRunPhase = (
  task: AfterRunTask,
  runtime: AfterRunRuntime,
  context: typeof BACKGROUND_CONTEXT,
) => Promise<void>;
type Runtime = Awaited<ReturnType<typeof createPhoenixRuntime>>;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeAfterRunRunner(
  runtime: Runtime,
  options: {
    key: string;
    taskId: TaskId;
    now: () => number;
    readAssistantText: () => Promise<string>;
    signalValue: Record<string, unknown>;
    failingCommits?: number[];
  },
) {
  const subagentTask = createSubagentTask({
    readAssistantText: options.readAssistantText,
    defaultBudgetTokens: null,
    defaultUsdBudget: null,
  });
  const failingCommits = options.failingCommits ?? [];
  let commits = 0;
  const stub = {
    taskId: options.taskId,
    conversationId: ROOT_CONVERSATION_ID,
    snapshot: (token: unknown, ...rest: unknown[]) =>
      (runtime.harness.snapshot as unknown as (...args: unknown[]) => Promise<unknown>)(
        token,
        ...rest,
      ),
    readSignal: async () => ({
      kind: "value",
      value: options.signalValue,
    }),
    conversation: (id: unknown, context: unknown) =>
      (runtime.harness.conversation as unknown as (...args: unknown[]) => Promise<unknown>)(
        id,
        context,
      ),
    now: options.now,
    commit: async (change: unknown, context: unknown) => {
      commits += 1;
      if (failingCommits.includes(commits)) throw new Error("settle blew up");
      const apply = change as (tx: unknown, current: undefined) => unknown;
      await runtime.harness.commit(
        (tx) => apply(tx, undefined) as never,
        context as typeof BACKGROUND_CONTEXT,
      );
    },
  };
  const phase = subagentTask.definition.phases.afterRun as unknown as AfterRunPhase;
  const runKey = `run:${String(options.taskId)}:0`;
  return () =>
    phase(
      {
        input: { key: options.key },
        state: { status: "running", checkpoint: { phase: "afterRun", key: runKey } },
      } as unknown as AfterRunTask,
      stub as unknown as AfterRunRuntime,
      BACKGROUND_CONTEXT,
    );
}

async function seedWorkerSession(
  runtime: Runtime,
  options: {
    key: string;
    taskId: TaskId;
    now: number;
    conversationId?: ConversationId;
    rowOverrides?: Partial<SessionRecord>;
    leaseHolder?: string | null;
  },
): Promise<ConversationId> {
  let conversationId = options.conversationId;
  let placeholderKey: string | undefined;
  if (conversationId === undefined) {
    const holder = await runtime.createChatSession({ title: `worker-${options.key}` });
    conversationId = holder.conversationId;
    placeholderKey = holder.key;
  }
  await runtime.harness.commit(async (tx) => {
    const sessions = await tx.doc(SessionsDoc);
    if (placeholderKey !== undefined) delete sessions.sessions[placeholderKey];
    const template = sessions.sessions[MAIN_SESSION_KEY];
    assert.ok(template);
    sessions.sessions[options.key] = {
      ...template,
      key: options.key,
      conversationId,
      kind: "task",
      state: "running",
      phase: "awaiting-run",
      title: "Settle fixture",
      task: "Do the work",
      taskId: String(options.taskId),
      turns: 0,
      lastSummary: null,
      lastError: null,
      updatedAt: options.now,
      ...options.rowOverrides,
    };
    const lease = await tx.doc(SessionLeaseDoc);
    const holder = options.leaseHolder === undefined ? options.key : options.leaseHolder;
    lease.lease =
      holder === null
        ? { holder: null, acquiredAt: 0, renewedAt: 0, expiresAt: 0 }
        : {
            holder,
            acquiredAt: options.now,
            renewedAt: options.now,
            expiresAt: options.now + 60_000,
          };
  }, BACKGROUND_CONTEXT);
  return conversationId;
}

async function settleFailureFixture(
  failingCommits: number[],
  options: {
    rowOverrides?: Partial<SessionRecord>;
    leaseHolder?: string | null;
    taskId?: TaskId;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-settle-failure-"));
  const config = makeTempConfig(dir);
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage("Received the settle-failure report"),
    fauxAssistantMessage("Received it once"),
  ]);
  const runtime = await createPhoenixRuntime({
    config,
    models,
    onSwapRequested: () => undefined,
  });
  const key = "agent:main:subagent-settle";
  const taskId = options.taskId ?? (41 as TaskId);
  const reportId = `${key}:task:${String(taskId)}:settle-failed`;
  let now = Date.now();
  // A row mid-flight: `running`, holding the lease, its durable task the one this handler settles.
  await seedWorkerSession(runtime, {
    key,
    taskId,
    now,
    rowOverrides: options.rowOverrides,
    leaseHolder: options.leaseHolder,
  });
  // Commit indices (1-based, counted across every `settle()` on this fixture) that throw: 1 = the
  // settle commit, 2 = the report admission, 3 = the accounting. Every other commit lands in the
  // real harness. `unanswered` keeps the settle on a failure path without inventing an answer entry.
  const settle = makeAfterRunRunner(runtime, {
    key,
    taskId,
    now: () => now,
    readAssistantText: async () => "",
    signalValue: { status: "unanswered", reason: "harness closed" },
    failingCommits,
  });
  return {
    runtime,
    key,
    reportId,
    settle,
    advanceClock: () => {
      now += 1_000;
    },
    close: async () => {
      await runtime.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("A settle that throws still reports the run (#150)", () => {
  // `afterRun` is driven on one checkpoint, the way `control-ui-chat.test.ts` drives its phases: the
  // task machinery is not the subject here, the catch that has to survive a failed settle is.

  it("admits a report the owner can see, before the accounting lands", async () => {
    const f = await settleFailureFixture([1]);
    try {
      // The settle commit throws; the phase must still account for the run and still fail the task.
      await assert.rejects(f.settle, /settle blew up/);

      const reports = await f.runtime.harness.snapshot(SubagentReportsDoc, BACKGROUND_CONTEXT);
      const report = reports?.reports[f.reportId];
      assert.ok(report, "the settle failure must reach the owner, not just the dashboard row");
      assert.equal(report.status, "failed");
      assert.match(report.summary, /settle blew up/, "the summary names the underlying failure");
      assert.equal(report.key, f.key);
      assert.ok(
        report.summary.length <= SUBAGENT_REPORT_SUMMARY_CHARS,
        "the same bound the other reporters apply",
      );
      assert.notEqual(report.deliveredAt, null, "the report was admitted into main");

      // Ordering, as the settle path has it: the admission writes before the record does, so the
      // report is stored by the time the accounting commit runs. That is observable here — the run's
      // answer is reported by a report that exists, while the row below carries the accounting — and
      // it is what the two commits guarantee rather than merely doing both.
      await f.runtime.harness.commit(async (tx) => {
        const submission = await tx.submissionByRequest(
          ROOT_CONVERSATION_ID,
          `report:${f.reportId}`,
        );
        assert.ok(submission, "main holds the admission, not only the report document");
        const row = (await tx.doc(SessionsDoc)).sessions[f.key];
        assert.equal(row?.state, "failed");
        assert.equal(row?.phase, null, "settle failure must clear any live phase (#242)");
        assert.equal(row?.continuable, false, "settle failure must clear continuable (#242)");
        assert.equal(row?.lastError, "Settle failed: settle blew up");
        assert.equal(row?.turns, 1, "the run is accounted for");
        const lease = await tx.doc(SessionLeaseDoc);
        assert.equal(lease.lease.holder, null, "the lease is released");
      }, BACKGROUND_CONTEXT);
      assert.equal(
        Object.keys(
          (await f.runtime.harness.snapshot(SubagentReportsDoc, BACKGROUND_CONTEXT))?.reports ?? {},
        ).length,
        1,
        "one report per failed settle",
      );
    } finally {
      await f.close();
    }
  });

  it("admits the report once when the catch runs again", async () => {
    // Commit 1 is the first settle (thrown), 2 the admission, 3 the accounting, 4 the retried settle.
    const f = await settleFailureFixture([1, 4]);
    try {
      await assert.rejects(f.settle, /settle blew up/);
      const first = await f.runtime.harness.snapshot(SubagentReportsDoc, BACKGROUND_CONTEXT);
      const admitted = first?.reports[f.reportId];
      assert.ok(admitted);
      f.advanceClock();
      // A retried invocation runs the same catch: the report id is already there, so nothing is
      // re-admitted and the owner gets no second turn for one failure.
      await assert.rejects(f.settle, /settle blew up/);
      const second = (await f.runtime.harness.snapshot(SubagentReportsDoc, BACKGROUND_CONTEXT))
        ?.reports;
      assert.equal(
        second?.[f.reportId]?.createdAt,
        admitted.createdAt,
        "the report is not rewritten",
      );
      assert.equal(second?.[f.reportId]?.deliveredAt, admitted.deliveredAt);
      assert.equal(Object.keys(second ?? {}).length, 1);
      const row = (await f.runtime.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT))?.sessions[
        f.key
      ];
      assert.equal(row?.turns, 1, "retried settle-failure catch must not double-count turns");
    } finally {
      await f.close();
    }
  });

  it("keeps the accounting and the original error when the report itself cannot be admitted", async () => {
    // Commits 1 and 2 fail: the settle, then the admission. The accounting (3) must still land.
    const f = await settleFailureFixture([1, 2]);
    try {
      await assert.rejects(f.settle, /settle blew up/);

      const reports = await f.runtime.harness.snapshot(SubagentReportsDoc, BACKGROUND_CONTEXT);
      assert.equal(
        reports?.reports[f.reportId],
        undefined,
        "nothing was admitted — that is the failure under test",
      );
      await f.runtime.harness.commit(async (tx) => {
        const row = (await tx.doc(SessionsDoc)).sessions[f.key];
        assert.equal(row?.state, "failed", "a failed report must not cost the accounting");
        assert.equal(row?.phase, null);
        assert.equal(row?.continuable, false);
        assert.equal(row?.lastError, "Settle failed: settle blew up");
        assert.equal(row?.turns, 1);
        const lease = await tx.doc(SessionLeaseDoc);
        assert.equal(lease.lease.holder, null);
      }, BACKGROUND_CONTEXT);
    } finally {
      await f.close();
    }
  });

  it("clears phase and continuable when settle fails (#242)", async () => {
    const f = await settleFailureFixture([1], {
      rowOverrides: { phase: "awaiting-run", continuable: true },
    });
    try {
      await assert.rejects(f.settle, /settle blew up/);
      const row = (await f.runtime.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT))?.sessions[
        f.key
      ];
      assert.equal(row?.state, "failed");
      assert.equal(row?.phase, null);
      assert.equal(row?.continuable, false);
    } finally {
      await f.close();
    }
  });

  it("does not overwrite a newer task row, lease, or emit a report on stale settle failure (#242)", async () => {
    const f = await settleFailureFixture([1], {
      taskId: 41 as TaskId,
      rowOverrides: {
        taskId: "42",
        state: "running",
        phase: "awaiting-run",
        turns: 2,
        lastSummary: "resumed run",
        lastError: null,
      },
      leaseHolder: "agent:main:subagent-settle",
    });
    try {
      await assert.rejects(f.settle, /settle blew up/);
      const reports = await f.runtime.harness.snapshot(SubagentReportsDoc, BACKGROUND_CONTEXT);
      assert.equal(
        reports?.reports[f.reportId],
        undefined,
        "stale task failure must not admit a report against the newer task",
      );
      const row = (await f.runtime.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT))?.sessions[
        f.key
      ];
      assert.equal(row?.taskId, "42");
      assert.equal(row?.state, "running");
      assert.equal(row?.phase, "awaiting-run");
      assert.equal(row?.turns, 2);
      assert.equal(row?.lastSummary, "resumed run");
      assert.equal(row?.lastError, null);
      const lease = await f.runtime.harness.snapshot(SessionLeaseDoc, BACKGROUND_CONTEXT);
      assert.equal(
        lease?.lease.holder,
        f.key,
        "stale task failure must not release the newer task's lease",
      );
    } finally {
      await f.close();
    }
  });

  it("does not overwrite an already-settled row or emit a report on settle failure (#242)", async () => {
    const f = await settleFailureFixture([1], {
      taskId: 41 as TaskId,
      rowOverrides: {
        taskId: "41",
        state: "done",
        phase: null,
        continuable: false,
        turns: 1,
        lastSummary: "closed",
        lastError: null,
      },
      leaseHolder: null,
    });
    try {
      await assert.rejects(f.settle, /settle blew up/);
      const reports = await f.runtime.harness.snapshot(SubagentReportsDoc, BACKGROUND_CONTEXT);
      assert.equal(reports?.reports[f.reportId], undefined);
      const row = (await f.runtime.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT))?.sessions[
        f.key
      ];
      assert.equal(row?.state, "done");
      assert.equal(row?.turns, 1);
      assert.equal(row?.lastSummary, "closed");
      assert.equal(row?.lastError, null);
    } finally {
      await f.close();
    }
  });
});

describe("afterRun worker conversation wait (#242)", () => {
  it("does not block settlement or lease release on a busy main conversation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-afterrun-main-busy-"));
    const config = makeTempConfig(dir);
    const mainStarted = deferred();
    const releaseMain = deferred();
    const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    type FauxResponse = Parameters<typeof faux.setResponses>[0][number];
    const respond: FauxResponse = async (context) => {
      const text = JSON.stringify(context.messages);
      if (text.includes("HOLD_MAIN")) {
        mainStarted.resolve();
        await releaseMain.promise;
        return fauxAssistantMessage("main released");
      }
      return fauxAssistantMessage("ok");
    };
    faux.setResponses([respond, respond, respond]);

    const runtime = await createPhoenixRuntime({
      config,
      models,
      onSwapRequested: () => undefined,
    });
    try {
      // Keep main genuinely busy with an in-flight turn.
      const mainConv = await runtime.harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
      assert.ok(mainConv);
      const mainSubmission = await mainConv.submit(
        { type: "input", content: "HOLD_MAIN" },
        BACKGROUND_CONTEXT,
      );
      await mainStarted.promise;

      // Also verify the real background task runner (`spawnSubagent`) settles while main is busy,
      // and drive `afterRun` directly with `runtime.conversationId === ROOT_CONVERSATION_ID`.
      const spawned = await runtime.spawnSubagent({ task: "Work while main is busy" });
      const deadline = Date.now() + 4_000;
      let spawnedState = "running";
      while (Date.now() < deadline) {
        const row = (await runtime.sessions()).find((s) => s.key === spawned.key);
        spawnedState = row?.state ?? spawnedState;
        if (spawnedState !== "running" && spawnedState !== "waiting") break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(spawnedState, "done", "spawned subagent must settle while main is busy");
      assert.equal((await runtime.leaseStatus()).holder, null);

      const key = "agent:main:subagent-worker-wait";
      const taskId = 77 as TaskId;
      const now = Date.now();
      await seedWorkerSession(runtime, { key, taskId, now });
      const settle = makeAfterRunRunner(runtime, {
        key,
        taskId,
        now: () => now,
        readAssistantText: async () => "worker answer",
        signalValue: { status: "done", type: "input", answer: undefined },
      });

      // Must settle while main is still busy — if afterRun waited on ROOT_CONVERSATION_ID, this times out.
      await Promise.race([
        settle(),
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error("afterRun blocked on busy main conversation")), 2_000),
        ),
      ]);

      const settled = (await runtime.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT))?.sessions[
        key
      ];
      assert.equal(settled?.state, "done");
      assert.equal(settled?.phase, null);
      assert.equal((await runtime.leaseStatus()).holder, null);

      releaseMain.resolve();
      await mainSubmission.wait(BACKGROUND_CONTEXT);
    } finally {
      releaseMain.resolve();
      await runtime.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits for a steered follow-up on the worker conversation before settling and releasing the lease", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-afterrun-worker-steer-"));
    const config = makeTempConfig(dir);
    const steerStarted = deferred();
    const releaseSteer = deferred();
    const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    type FauxResponse = Parameters<typeof faux.setResponses>[0][number];
    const respond: FauxResponse = async (context) => {
      const text = JSON.stringify(context.messages);
      if (text.includes("HOLD_STEER")) {
        steerStarted.resolve();
        await releaseSteer.promise;
        return fauxAssistantMessage("steer done");
      }
      return fauxAssistantMessage("ok");
    };
    faux.setResponses([respond, respond, respond]);

    const runtime = await createPhoenixRuntime({
      config,
      models,
      onSwapRequested: () => undefined,
    });
    try {
      const key = "agent:main:subagent-worker-steer";
      const taskId = 78 as TaskId;
      const now = Date.now();
      const workerConvId = await seedWorkerSession(runtime, { key, taskId, now });

      // Simulate a steered follow-up running on the worker conversation while main is idle.
      const workerConv = await runtime.harness.conversation(workerConvId, BACKGROUND_CONTEXT);
      assert.ok(workerConv);
      const steerSubmission = await workerConv.submit(
        { type: "input", content: "HOLD_STEER" },
        BACKGROUND_CONTEXT,
      );
      await steerStarted.promise;

      const settle = makeAfterRunRunner(runtime, {
        key,
        taskId,
        now: () => now,
        readAssistantText: async () => "worker answer",
        signalValue: { status: "done", type: "input", answer: undefined },
      });

      let settledDone = false;
      const afterRunPromise = settle().then(() => {
        settledDone = true;
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(
        settledDone,
        false,
        "afterRun must wait while the worker conversation has a live follow-up",
      );
      assert.equal(
        (await runtime.leaseStatus()).holder,
        key,
        "lease must stay held until the worker's follow-up finishes",
      );

      releaseSteer.resolve();
      await steerSubmission.wait(BACKGROUND_CONTEXT);
      await afterRunPromise;

      const settled = (await runtime.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT))?.sessions[
        key
      ];
      assert.equal(settled?.state, "done");
      assert.equal((await runtime.leaseStatus()).holder, null);
    } finally {
      releaseSteer.resolve();
      await runtime.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("report delivery contract (#234)", () => {
  it("leaves a report that fits untouched", () => {
    const text = "Verdict: green. 10 findings, all P2.";
    assert.equal(boundReportSummary(text), text);
  });

  it("makes a truncation visible and says where the rest is", () => {
    const text = "x".repeat(SUBAGENT_REPORT_SUMMARY_CHARS + 1_500);
    const bounded = boundReportSummary(text);
    assert.ok(bounded.length < text.length + 200, "the bound still bounds");
    assert.ok(
      bounded.startsWith("x".repeat(SUBAGENT_REPORT_SUMMARY_CHARS)),
      "the kept prefix is intact",
    );
    // The failure this guards: a silent cut is indistinguishable from a session that stopped writing.
    assert.match(bounded, /truncated: 1500 of \d+ chars omitted/);
    assert.match(bounded, /session_send/);
    assert.match(bounded, /read its conversation/);
  });

  it("tells every worker the limit inside its brief", () => {
    assert.match(SUBAGENT_REPLY_CONTRACT, /truncated to 4,000 characters/);
    assert.match(SUBAGENT_REPLY_CONTRACT, /Put the full report in a file/);
    assert.match(SUBAGENT_REPLY_CONTRACT, /names that file/);
  });
});
