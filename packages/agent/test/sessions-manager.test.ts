import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { ROOT_CONVERSATION_ID, type TaskId } from "@earendil-works/pi-durable";
import { MAIN_SESSION_KEY } from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";
import { SessionsDoc, SubagentReportsDoc } from "../src/sessions/state.ts";
import { makeTempConfig } from "./sessions-test-support.ts";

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
