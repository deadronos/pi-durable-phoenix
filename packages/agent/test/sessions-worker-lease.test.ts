import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, type TaskId } from "@earendil-works/pi-durable";
import { createPhoenixRuntime } from "../src/runtime.ts";
import { createSubagentTask, SessionManager } from "../src/sessions.ts";
import { SessionLeaseDoc, SessionsDoc, SubagentReportsDoc } from "../src/sessions/state.ts";
import { makeTempConfig } from "./sessions-test-support.ts";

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
