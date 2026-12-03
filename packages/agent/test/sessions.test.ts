import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  ROOT_CONVERSATION_ID,
  type RunningTask,
  type TaskId,
  type TaskRuntime,
} from "@earendil-works/pi-durable";
import { type AgentConfig, MAIN_SESSION_KEY } from "@pi-phoenix/core";
import { SessionLeaseDoc, SessionsDoc, SubagentReportsDoc } from "../src/sessions/state.ts";
import { createPhoenixRuntime } from "../src/runtime.ts";
import { createSubagentTask, SessionManager, type SubagentTaskInput } from "../src/sessions.ts";

function makeTempConfig(rootDir: string): AgentConfig {
  const dataDir = join(rootDir, "data");
  const liveDir = join(rootDir, "slots", "blue");
  const stagingDir = join(rootDir, "slots", "green");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(liveDir, { recursive: true });
  mkdirSync(stagingDir, { recursive: true });
  return {
    telegramBotToken: "",
    allowedTelegramUserId: 12345,
    provider: "faux",
    modelId: "faux-1",
    dataDir,
    liveDir,
    stagingDir,
    slot: "blue",
    generation: 1,
    heartbeatIntervalMs: 500,
    headless: true,
  };
}

describe("SessionManager (P1)", () => {
  it("allocates unique session keys for simultaneous requests with the same slug", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-sessions-concurrent-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([fauxAssistantMessage("Done"), fauxAssistantMessage("Received")]);
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const [first, second] = await Promise.all([
          runtime.spawnSubagent({ task: "Same task" }),
          runtime.spawnSubagent({ task: "Same task" }),
        ]);
        assert.notEqual(first.key, second.key);
        const sessions = await runtime.sessions();
        assert.ok(sessions.some((record) => record.key === first.key));
        assert.ok(sessions.some((record) => record.key === second.key));
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates an independent idle chat without a durable task", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-chat-create-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const chat = await runtime.createChatSession({ title: "Web planning" });
        assert.equal(chat.kind, "chat");
        assert.equal(chat.state, "idle");
        assert.equal(chat.taskId, null);
        assert.equal(chat.phase, null);
        assert.equal(chat.parentKey, MAIN_SESSION_KEY);
        assert.equal(chat.title, "Web planning");
        assert.match(chat.key, /^agent:main:chat-web-planning$/);
        assert.ok((await runtime.sessions()).some((record) => record.key === chat.key));
        const conversation = await runtime.harness.conversation(
          chat.conversationId,
          BACKGROUND_CONTEXT,
        );
        const page = await conversation?.entries({}, 10, undefined, BACKGROUND_CONTEXT);
        assert.equal(page?.items.length, 0, "creating a chat must not submit a model turn");
        assert.equal(faux.state.callCount, 0);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records main, spawns deduped subagents, steers and closes them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-sessions-test-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("subagent ack 1"),
        fauxAssistantMessage("subagent ack 2"),
        fauxAssistantMessage("steered"),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });

      // main is recorded during boot
      const initial = await runtime.sessions();
      assert.ok(initial.some((session) => session.key === MAIN_SESSION_KEY));

      const first = await runtime.spawnSubagent({ task: "Investigate the flaky test" });
      assert.equal(first.key, "agent:main:subagent-investigate-the-flaky-test");
      assert.equal(first.parentKey, MAIN_SESSION_KEY);
      assert.equal(first.kind, "task");
      assert.equal(first.state, "running");

      const second = await runtime.spawnSubagent({ task: "Investigate the flaky test" });
      assert.equal(second.key, "agent:main:subagent-investigate-the-flaky-test-2");

      const listed = await runtime.sessions();
      const keys = listed.map((session) => session.key);
      assert.ok(keys.includes(first.key) && keys.includes(second.key));

      assert.equal((await runtime.steerSession("agent:main:nope", "hi")).ok, false);
      assert.equal((await runtime.steerSession(MAIN_SESSION_KEY, "hi")).ok, false);

      const steered = await runtime.steerSession(first.key, "Focus on the timeout assertion");
      assert.equal(steered.ok, true, steered.error ?? "steer failed");

      const closed = await runtime.closeSession(first.key, { reason: "done for the test" });
      assert.equal(closed.ok, true, closed.error ?? "close failed");
      const afterClose = await runtime.sessions();
      const closedRecord = afterClose.find((session) => session.key === first.key);
      assert.equal(closedRecord?.state, "done");
      assert.equal(closedRecord?.lastSummary, "done for the test");

      // main can never be closed
      assert.equal((await runtime.closeSession(MAIN_SESSION_KEY)).ok, false);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Durable subagents (P2)", () => {
  it("runs a subagent through its durable task and reports back to main", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-subagent-p2-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("worker: done, found the flaky assertion"),
        fauxAssistantMessage("main: thanks for the report"),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });

      const spawned = await runtime.spawnSubagent({ task: "Find the flaky assertion" });
      assert.equal(spawned.state, "running");
      await runtime.harness.commit(async (tx) => {
        assert.ok(spawned.taskId);
        const owned = await tx.scanConversations(
          { ownerTaskId: Number(spawned.taskId) as TaskId },
          1,
        );
        assert.equal(owned.items[0]?.id, spawned.conversationId);
      }, BACKGROUND_CONTEXT);

      // Wait for the durable task to settle the run and write the result back.
      const deadline = Date.now() + 8_000;
      let finished = false;
      while (Date.now() < deadline) {
        const sessions = await runtime.sessions();
        const current = sessions.find((session) => session.key === spawned.key);
        if (current !== undefined && (current.state === "done" || current.state === "failed")) {
          finished = true;
          assert.equal(current.state, "done", current.lastError ?? "subagent failed");
          assert.match(current.lastSummary ?? "", /flaky assertion/);
          assert.equal(current.turns, 1);
          // #52: the spawn-time phase must not survive the terminal transition.
          assert.equal(current.phase, null, "settled session kept a stale phase");
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(finished, "subagent session did not settle");

      await runtime.harness.commit(async (tx) => {
        const reports = await tx.doc(SubagentReportsDoc);
        const report = Object.values(reports.reports).find((item) => item.key === spawned.key);
        assert.ok(report?.deliveredAt, "settlement must record durable delivery");
        const submission = await tx.submissionByRequest(
          ROOT_CONVERSATION_ID,
          `report:${report.id}`,
        );
        assert.ok(submission, "the parent report must be admitted by settlement");
        // #76: the model must be able to tell a machine report from an owner turn, and the
        // durable entry must carry the full origin (channel + session), not just the channel.
        assert.ok(submission.entry !== undefined, "the admitted report must have an entry");
        const reportEntry = await tx.entry(submission.entry);
        assert.ok(reportEntry, "the admitted report entry must be readable");
        const data = reportEntry.data as { source?: string; sessionKey?: string } | undefined;
        assert.equal(data?.source, "subagent");
        assert.equal(data?.sessionKey, spawned.key);
      }, BACKGROUND_CONTEXT);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("repairs a phase left behind by a pre-#52 terminal transition on the next boot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-phase-repair-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      // First boot: simulate the old bug — a settled row still holding its spawn-time phase.
      const first = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      await first.harness.commit(async (tx) => {
        const doc = await tx.doc(SessionsDoc);
        const template = doc.sessions[MAIN_SESSION_KEY];
        assert.ok(template);
        doc.sessions["agent:main:subagent-legacy"] = {
          ...template,
          key: "agent:main:subagent-legacy",
          kind: "task",
          state: "done",
          phase: "awaiting-run",
          taskId: null,
          turns: 1,
        };
        doc.sessions["agent:main:subagent-busy"] = {
          ...template,
          key: "agent:main:subagent-busy",
          kind: "task",
          state: "running",
          phase: "awaiting-run",
          taskId: null,
        };
      }, BACKGROUND_CONTEXT);
      await first.close();

      // Second boot: the phase repair clears the settled row, and the #126 boot sweep settles the
      // row the previous process left busy — a phase must never outlive the process that wrote it.
      const second = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const sessions = await second.sessions();
        const legacy = sessions.find((s) => s.key === "agent:main:subagent-legacy");
        const busy = sessions.find((s) => s.key === "agent:main:subagent-busy");
        assert.equal(legacy?.state, "done");
        assert.equal(legacy?.phase, null, "boot must clear a stale phase");
        assert.equal(
          busy?.state,
          "interrupted",
          "a busy row from a dead process is orphaned (#126)",
        );
        assert.equal(busy?.phase, null, "the sweep's terminal write clears the phase");
        assert.equal(busy?.lastError, "interrupted by restart while running");
      } finally {
        await second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops a subagent that exceeds its token budget instead of running it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-subagent-budget-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([fauxAssistantMessage("should never run")]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });

      const spawned = await runtime.spawnSubagent({ task: "Doomed task", budgetTokens: 0 });
      const deadline = Date.now() + 8_000;
      let record = (await runtime.sessions()).find((session) => session.key === spawned.key);
      while (Date.now() < deadline && record?.state !== "failed") {
        await new Promise((resolve) => setTimeout(resolve, 50));
        record = (await runtime.sessions()).find((session) => session.key === spawned.key);
      }
      assert.equal(record?.state, "failed");
      assert.match(record?.lastError ?? "", /token budget exhausted/);
      assert.equal(
        record?.turns,
        0,
        "the worker must not run a turn when the budget is already spent",
      );
      assert.equal(
        (await runtime.leaseStatus()).holder,
        null,
        "budget rejection must release the lease",
      );

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers a report written by an older runtime before it could report to main", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-subagent-recovery-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([fauxAssistantMessage("Received the report")]);
      const open = () => createPhoenixRuntime({ config, models, onSwapRequested: () => undefined });
      const original = await open();
      const key = "agent:main:subagent-investigate";
      const id = `${key}:1`;
      await original.harness.commit(async (tx) => {
        const doc = await tx.doc(SubagentReportsDoc);
        doc.reports[id] = {
          id,
          key,
          status: "done",
          summary: "Saved before the old process stopped",
          createdAt: Date.now(),
          deliveredAt: null,
        };
      }, BACKGROUND_CONTEXT);
      await original.close();

      const reopened = await open();
      try {
        await reopened.harness.commit(async (tx) => {
          const submission = await tx.submissionByRequest(ROOT_CONVERSATION_ID, `report:${id}`);
          assert.ok(submission, "the stored report must be admitted during recovery");
          const doc = await tx.doc(SubagentReportsDoc);
          assert.ok(doc.reports[id]?.deliveredAt, "the recovered admission must be recorded");
        }, BACKGROUND_CONTEXT);
      } finally {
        await reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Warm worker & lease (P3)", () => {
  it("records a warm-worker compaction only after a summary is placed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-subagent-compaction-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("First worker reply"),
        fauxAssistantMessage("Second worker reply"),
        fauxAssistantMessage("Compacted worker context"),
      ]);
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const sessions = new SessionManager({
          harness: runtime.harness,
          registry: createRegistry(),
          defaultModel: { provider: "faux", modelId: "faux-1" },
          defaultPersona: "phoenix",
          ownerUserId: config.allowedTelegramUserId,
          stagingDir: config.stagingDir,
          compactionThresholdTokens: 10,
          subagentTask: createSubagentTask({
            defaultBudgetTokens: null,
            defaultUsdBudget: null,
            readAssistantText: async () => "",
          }),
        });
        const worker = await sessions.ensureWarmWorker();
        await runtime.harness.commit(async (tx) => {
          const doc = await tx.doc(SessionsDoc);
          const record = doc.sessions[worker.key];
          assert.ok(record);
          record.usedTokens = 100;
          record.lastSummary = "Worker result";
        }, BACKGROUND_CONTEXT);
        assert.equal(
          await sessions.maybeCompact(worker.key),
          false,
          "empty context has no summary",
        );
        assert.equal((await sessions.get(worker.key))?.lastCompactedAt, null);

        const conversation = await runtime.harness.conversation(
          worker.conversationId,
          BACKGROUND_CONTEXT,
        );
        assert.ok(conversation);
        await conversation.configure({ compaction: { keepRecentTokens: 8 } }, BACKGROUND_CONTEXT);
        for (const content of ["First worker input".repeat(10), "Second worker input".repeat(10)]) {
          const submission = await conversation.submit(
            { type: "input", content },
            BACKGROUND_CONTEXT,
          );
          await submission.wait(BACKGROUND_CONTEXT);
        }
        assert.equal(await sessions.maybeCompact(worker.key), true);
        const compacted = await sessions.get(worker.key);
        assert.ok(compacted?.lastCompactedAt);
        assert.equal(compacted.lastSummary, "Worker result");
        assert.equal(
          await sessions.maybeCompact(worker.key),
          false,
          "usage must advance before retry",
        );
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reuses one warm worker conversation across tasks and holds the staging lease", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-subagent-p3-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("warm run 1"),
        fauxAssistantMessage("main ack 1"),
        fauxAssistantMessage("warm run 2"),
        fauxAssistantMessage("main ack 2"),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });

      const first = await runtime.spawnWarmSubagent({ task: "First warm task" });
      assert.equal(first.key, "agent:main:subagent-worker");
      assert.equal(first.kind, "worker");
      const conversationId = first.conversationId;

      const waitDone = async (): Promise<void> => {
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          const record = (await runtime.sessions()).find((s) => s.key === first.key);
          if (record !== undefined && (record.state === "done" || record.state === "failed")) {
            assert.equal(record.state, "done", record.lastError ?? "warm run failed");
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error("warm worker did not settle");
      };
      await waitDone();

      // The lease is released when the run settles.
      assert.equal((await runtime.leaseStatus()).holder, null);

      // Compaction bookkeeping must not clobber the run outcome, and a tiny budget must
      // never trigger it (the first run used 5140 tokens against a 1500 budget).
      const afterFirst = (await runtime.sessions()).find((s) => s.key === first.key);
      assert.equal(afterFirst?.lastSummary, "warm run 1");
      assert.equal(afterFirst?.lastCompactedAt, null);

      const second = await runtime.spawnWarmSubagent({ task: "Second warm task" });
      assert.equal(
        second.conversationId,
        conversationId,
        "warm worker must reuse its conversation",
      );
      await waitDone();

      const reports = await runtime.harness.snapshot(SubagentReportsDoc, BACKGROUND_CONTEXT);
      assert.deepEqual(
        Object.values(reports?.reports ?? {})
          .map((report) => report.summary)
          .toSorted(),
        ["warm run 1", "warm run 2"],
      );

      // A parallel non-warm subagent gets its own conversation.
      const parallel = await runtime.spawnSubagent({ task: "Parallel task" });
      assert.notEqual(parallel.conversationId, conversationId);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closes a waiting worker by aborting its background task", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-subagent-close-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        await runtime.harness.commit(async (tx) => {
          const doc = await tx.doc(SessionLeaseDoc);
          const now = Date.now();
          doc.lease = { holder: "other", acquiredAt: now, renewedAt: now, expiresAt: now + 60_000 };
        }, BACKGROUND_CONTEXT);
        const worker = await runtime.spawnWarmSubagent({ task: "Wait for the lease" });
        assert.ok(worker.taskId);
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline) {
          const current = (await runtime.sessions()).find((session) => session.key === worker.key);
          if (current?.state === "waiting") break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const waiting = (await runtime.sessions()).find((session) => session.key === worker.key);
        assert.equal(waiting?.state, "waiting");
        await assert.rejects(
          runtime.spawnWarmSubagent({ task: "Replace the waiting task" }),
          /busy/,
        );
        assert.equal((await runtime.closeSession(worker.key)).ok, true);
        const task = await runtime.harness.getTask(
          Number(worker.taskId) as TaskId,
          BACKGROUND_CONTEXT,
        );
        assert.equal(task?.state.status, "terminal");
        if (task?.state.status === "terminal") assert.equal(task.state.outcome.status, "aborted");
        assert.equal((await runtime.leaseStatus()).holder, "other");
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Turn-boundary visibility & lease break (#50)", () => {
  it("marks a spawned session awaiting-run and records a lease break", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-session-phase-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([fauxAssistantMessage("phase check")]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });

      const spawned = await runtime.spawnSubagent({ task: "Phase probe" });
      assert.equal(spawned.phase, "awaiting-run", "a fresh spawn is parked awaiting its run");

      // The driver takes the lease; break it as an operator would for a wedged holder.
      const lease = await runtime.leaseStatus();
      if (lease.holder !== null) {
        const broken = await runtime.breakLease("test break");
        assert.equal(broken.released, lease.holder);
        assert.equal((await runtime.leaseStatus()).holder, null);
      }

      // Breaking with no holder is a no-op, not an error.
      const again = await runtime.breakLease("nothing to do");
      assert.equal(again.released, null);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Read-only parallelism (#101)", () => {
  it("a read-only session does not wait for, or take, the staging lease", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-sessions-ro-"));
    const config = makeTempConfig(dir);
    const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage("looked it up")]);
    const runtime = await createPhoenixRuntime({
      config,
      models,
      onSwapRequested: () => undefined,
    });
    try {
      // Someone else holds the write lease: a read-only worker must not care.
      await runtime.harness.commit(async (tx) => {
        const doc = await tx.doc(SessionLeaseDoc);
        const now = Date.now();
        doc.lease = { holder: "other", acquiredAt: now, renewedAt: now, expiresAt: now + 60_000 };
      }, BACKGROUND_CONTEXT);

      const worker = await runtime.spawnSubagent({ task: "Read only", readOnly: true });
      const deadline = Date.now() + 2_000;
      let state = "running";
      while (Date.now() < deadline) {
        const current = (await runtime.sessions()).find((session) => session.key === worker.key);
        state = current?.state ?? state;
        if (state !== "running" && state !== "waiting") break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.notEqual(state, "waiting", "a read-only worker must not queue on the write lease");
      assert.equal(
        (await runtime.leaseStatus()).holder,
        "other",
        "and it must not have taken the lease",
      );
      const record = (await runtime.sessions()).find((session) => session.key === worker.key);
      assert.equal(record?.readOnly, true);
      assert.ok((record?.turns ?? 0) >= 1, "the run is accounted for");
      assert.equal(record?.state, "done");
    } finally {
      await runtime.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("A settle that throws still reports the run (#150)", () => {
  // `afterRun` is driven on one checkpoint, the way `control-ui-chat.test.ts` drives its phases: the
  // task machinery is not the subject here, the catch that has to survive a failed settle is.
  type Checkpoint = { phase: "run" } | { phase: "afterRun"; key: string };
  type AfterRunTask = RunningTask<SubagentTaskInput, Checkpoint, null>;
  type AfterRunRuntime = TaskRuntime<SubagentTaskInput, Checkpoint, null, object>;
  type AfterRunPhase = (
    task: AfterRunTask,
    runtime: AfterRunRuntime,
    context: typeof BACKGROUND_CONTEXT,
  ) => Promise<void>;

  async function settleFailureFixture(failingCommits: number[]) {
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
    const taskId = 41 as TaskId;
    const runKey = `run:${String(taskId)}:0`;
    const reportId = `${key}:task:${String(taskId)}:settle-failed`;
    let now = Date.now();
    // A row mid-flight: `running`, holding the lease, its durable task the one this handler settles.
    await runtime.harness.commit(async (tx) => {
      const sessions = await tx.doc(SessionsDoc);
      const template = sessions.sessions[MAIN_SESSION_KEY];
      assert.ok(template);
      sessions.sessions[key] = {
        ...template,
        key,
        kind: "task",
        state: "running",
        phase: "awaiting-run",
        title: "Settle failure",
        task: "Do the work, then fail to settle",
        taskId: String(taskId),
        turns: 0,
        lastSummary: null,
        lastError: null,
        updatedAt: now,
      };
      const lease = await tx.doc(SessionLeaseDoc);
      lease.lease = { holder: key, acquiredAt: now, renewedAt: now, expiresAt: now + 60_000 };
    }, BACKGROUND_CONTEXT);

    const subagentTask = createSubagentTask({
      readAssistantText: async () => "",
      defaultBudgetTokens: null,
      defaultUsdBudget: null,
    });
    // Commit indices (1-based, counted across every `settle()` on this fixture) that throw: 1 = the
    // settle commit, 2 = the report admission, 3 = the accounting. Every other commit lands in the
    // real harness.
    let commits = 0;
    const stub = {
      taskId,
      conversationId: ROOT_CONVERSATION_ID,
      snapshot: (token: unknown, ...rest: unknown[]) =>
        (runtime.harness.snapshot as unknown as (...args: unknown[]) => Promise<unknown>)(
          token,
          ...rest,
        ),
      // `unanswered` keeps the settle on a failure path without inventing an answer entry.
      readSignal: async () => ({
        kind: "value",
        value: { status: "unanswered", reason: "harness closed" },
      }),
      conversation: (id: unknown, context: unknown) =>
        (runtime.harness.conversation as unknown as (...args: unknown[]) => Promise<unknown>)(
          id,
          context,
        ),
      now: () => now,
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
    const settle = () =>
      phase(
        {
          input: { key },
          state: { status: "running", checkpoint: { phase: "afterRun", key: runKey } },
        } as unknown as AfterRunTask,
        stub as unknown as AfterRunRuntime,
        BACKGROUND_CONTEXT,
      );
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
      assert.ok(report.summary.length <= 800, "the same 800-char bound the other reporters apply");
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
        assert.equal(row?.lastError, "Settle failed: settle blew up");
        assert.equal(row?.turns, 1);
        const lease = await tx.doc(SessionLeaseDoc);
        assert.equal(lease.lease.holder, null);
      }, BACKGROUND_CONTEXT);
    } finally {
      await f.close();
    }
  });
});
