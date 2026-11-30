import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { type AgentConfig, MAIN_SESSION_KEY } from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";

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
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(finished, "subagent session did not settle");

      await runtime.close();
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

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Warm worker & lease (P3)", () => {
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

      // A parallel non-warm subagent gets its own conversation.
      const parallel = await runtime.spawnSubagent({ task: "Parallel task" });
      assert.notEqual(parallel.conversationId, conversationId);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
