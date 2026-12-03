import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { MAIN_SESSION_KEY, sessionIsContinuable } from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";
import { SessionLeaseDoc, SessionsDoc } from "../src/sessions/state.ts";
import {
  makeModels,
  makeTempConfig,
  recordOf,
  reportFor,
  settleTask,
  toolRound,
  waitForRecord,
} from "./session-continue-test-support.ts";

describe("A turn-limit stop is a pause, not a failure (#141)", () => {
  it("marks the session continuable and reports it as resumable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-turn-limit-"));
    try {
      const config = makeTempConfig(dir);
      const { faux, models } = makeModels();
      faux.setResponses([toolRound(), fauxAssistantMessage("report received")]);
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const spawned = await runtime.spawnSubagent({
          task: "Careful multi-step task",
          maxTurns: 1,
        });

        await settleTask(runtime, spawned.taskId);

        // #234: the reply limit travels with the brief, so the worker can write the report to a
        // file instead of discovering the cut after its answer has already been truncated.
        const worker = await runtime.harness.conversation(
          spawned.conversationId,
          BACKGROUND_CONTEXT,
        );
        assert.ok(worker !== undefined);
        const brief = (await worker.entries({}, 20, undefined, BACKGROUND_CONTEXT)).items
          .map((entry) => JSON.stringify(entry.model))
          .join("\n");
        assert.match(brief, /truncated to 4,000 characters/);
        assert.match(brief, /Put the full report in a file/);
        assert.match(brief, /Careful multi-step task/);

        const paused = await waitForRecord(runtime, spawned.key, (row) => row.state !== "running");
        assert.equal(paused.state, "failed", "a pause keeps the terminal `failed` state");
        assert.equal(paused.continuable, true);
        assert.equal(sessionIsContinuable(paused), true);
        assert.equal(
          paused.lastError,
          null,
          "a pause must not be labelled as a failure the dashboard renders",
        );
        assert.match(paused.lastSummary ?? "", /Stopped at 1 turn/);
        assert.match(paused.lastSummary ?? "", /resumable: subagent_continue/);
        assert.match(paused.lastSummary ?? "", new RegExp(spawned.key));
        assert.equal(paused.turns, 1, "the paused run is still accounted for");

        const report = await reportFor(runtime, spawned.key);
        assert.ok(report, "a pause still reports, or the owner never learns the session stopped");
        assert.equal(report.continuable, true);
        assert.equal(report.status, "failed", "the stored report shape is unchanged");
        assert.match(report.summary, /resumable: subagent_continue/);
        assert.ok(report.deliveredAt !== null, "the pause must be delivered, not just stored");

        const main = await runtime.harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
        assert.ok(main !== undefined);
        await main.waitForIdle(BACKGROUND_CONTEXT);
        const page = await main.entries({}, 20, undefined, BACKGROUND_CONTEXT);
        const texts = page.items.map((entry) => JSON.stringify(entry.model)).join("\n");
        assert.match(texts, /paused \(resumable\)/, "the owner-facing line says paused");
        assert.doesNotMatch(texts, /Subagent .* failed:/);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const interrupted of [false, true]) {
    it(`continues an ${interrupted ? "interrupted" : "exhausted"} run on its existing conversation`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "phoenix-continue-run-"));
      try {
        const config = makeTempConfig(dir);
        const { faux, models } = makeModels();
        faux.setResponses([
          toolRound(),
          fauxAssistantMessage("report received"),
          fauxAssistantMessage("finished after one more window"),
          fauxAssistantMessage("report received again"),
        ]);
        const runtime = await createPhoenixRuntime({
          config,
          models,
          onSwapRequested: () => undefined,
        });
        try {
          const spawned = await runtime.spawnSubagent({
            task: "Careful multi-step task",
            maxTurns: 1,
          });
          await settleTask(runtime, spawned.taskId);
          const paused = await waitForRecord(
            runtime,
            spawned.key,
            (row) => row.continuable === true,
          );

          if (interrupted) {
            await runtime.harness.commit(async (tx) => {
              const row = (await tx.doc(SessionsDoc)).sessions[spawned.key];
              assert.ok(row);
              row.state = "running";
              row.taskId = null;
              row.continuable = false;
            }, BACKGROUND_CONTEXT);
            assert.deepEqual((await runtime.sweepOrphanedSessions()).swept, [spawned.key]);
            assert.equal((await recordOf(runtime, spawned.key))?.state, "interrupted");
            await runtime.supervisorTick();
            assert.deepEqual((await runtime.sweepOrphanedSessions()).swept, []);
            assert.equal((await recordOf(runtime, spawned.key))?.state, "interrupted");
            const main = await runtime.harness.conversation(
              ROOT_CONVERSATION_ID,
              BACKGROUND_CONTEXT,
            );
            await main?.waitForIdle(BACKGROUND_CONTEXT);
            faux.setResponses([
              fauxAssistantMessage("finished after one more window"),
              fauxAssistantMessage("report received again"),
            ]);
          }

          const callsBefore = faux.state.callCount;
          const resumed = await runtime.continueSession(spawned.key);
          assert.equal(resumed.ok, true, resumed.ok ? "" : resumed.error);
          if (!resumed.ok) return;
          assert.equal(resumed.record.state, "running");
          assert.equal(resumed.record.continuable, false, "a resumed row is not still paused");
          assert.notEqual(
            resumed.record.taskId,
            paused.taskId,
            "a continue starts a new durable task",
          );

          // A second call while the resumed run is executing must not start another run.
          const twice = await runtime.continueSession(spawned.key);
          assert.equal(twice.ok, false);
          if (!twice.ok) {
            assert.match(twice.error, /not resumable/);
            assert.match(twice.error, /state running/);
          }

          const finished = await waitForRecord(
            runtime,
            spawned.key,
            (row) => row.state !== "running",
          );
          assert.equal(finished.state, "done", finished.lastSummary ?? "resumed run failed");
          assert.equal(finished.continuable, false);
          assert.match(finished.lastSummary ?? "", /finished after one more window/);
          assert.equal(finished.turns, 2, "the resumed run is a second settled run");
          assert.ok(
            faux.state.callCount > callsBefore,
            "the resumed run must actually call the model again",
          );
          // The mechanism, not just the outcome: a continue starts a run on the existing context, so
          // the worker's transcript gains no second task message — only the answer.
          const conversation = await runtime.harness.conversation(
            spawned.conversationId,
            BACKGROUND_CONTEXT,
          );
          const page = await conversation?.entries({}, 50, undefined, BACKGROUND_CONTEXT);
          const inputs = (page?.items ?? []).filter(
            (entry) => entry.kind === "phoenix.channel_input",
          );
          assert.equal(
            inputs.length,
            1,
            "a continue must not re-admit the task text as a new user message",
          );
        } finally {
          await runtime.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("refuses to resume a session that did not stop at its cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-continue-refuse-"));
    try {
      const config = makeTempConfig(dir);
      const { faux, models } = makeModels();
      faux.setResponses([
        fauxAssistantMessage("done in one answer"),
        fauxAssistantMessage("report received"),
      ]);
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const finished = await runtime.spawnSubagent({ task: "Simple task" });
        await settleTask(runtime, finished.taskId);
        await waitForRecord(runtime, finished.key, (row) => row.state === "done");

        const refused = await runtime.continueSession(finished.key);
        assert.equal(refused.ok, false);
        if (refused.ok) return;
        assert.match(refused.error, /not resumable/);
        assert.match(refused.error, /state done/);
        assert.equal(
          (await recordOf(runtime, finished.key))?.state,
          "done",
          "a refused resume must not touch the row",
        );

        const unknown = await runtime.continueSession("agent:main:subagent-nobody");
        assert.equal(unknown.ok, false);
        if (!unknown.ok) assert.match(unknown.error, /Unknown session/);

        const badKey = await runtime.continueSession("not-a-session-key");
        assert.equal(badKey.ok, false);
        if (!badKey.ok) assert.match(badKey.error, /Invalid session key/);

        const main = await runtime.continueSession(MAIN_SESSION_KEY);
        assert.equal(main.ok, false);
        if (!main.ok) assert.match(main.error, /no durable task/);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to resume while another session holds the staging lease", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-continue-lease-"));
    try {
      const config = makeTempConfig(dir);
      const { faux, models } = makeModels();
      faux.setResponses([toolRound(), fauxAssistantMessage("report received")]);
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const spawned = await runtime.spawnSubagent({ task: "Capped task", maxTurns: 1 });
        await settleTask(runtime, spawned.taskId);
        await waitForRecord(runtime, spawned.key, (row) => row.continuable === true);

        // A live writer: its lease has not expired, and resuming would put two writers in the slot.
        const holder = "agent:main:subagent-live-writer";
        await runtime.harness.commit(async (tx) => {
          const sessions = await tx.doc(SessionsDoc);
          const template = sessions.sessions[MAIN_SESSION_KEY];
          assert.ok(template);
          sessions.sessions[holder] = {
            ...template,
            key: holder,
            kind: "task",
            state: "running",
            phase: "awaiting-run",
            taskId: null,
          };
          const lease = await tx.doc(SessionLeaseDoc);
          lease.lease = {
            holder,
            acquiredAt: Date.now(),
            renewedAt: Date.now(),
            expiresAt: Date.now() + 60_000,
          };
        }, BACKGROUND_CONTEXT);

        const refused = await runtime.continueSession(spawned.key);
        assert.equal(refused.ok, false);
        if (!refused.ok) assert.match(refused.error, /staging lease is held by/);
        const after = await recordOf(runtime, spawned.key);
        assert.equal(after?.continuable, true, "a refused resume leaves the pause intact");
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to resume when a budget is exhausted, and a budget stop is never continuable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-continue-budget-"));
    try {
      const config = makeTempConfig(dir);
      const { faux, models } = makeModels();
      faux.setResponses([
        // 1: the capped run's tool round, 2: its pause report, 3: a budget-stopped session's report.
        toolRound(),
        fauxAssistantMessage("report received"),
        fauxAssistantMessage("report received again"),
      ]);
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const spawned = await runtime.spawnSubagent({ task: "Capped task", maxTurns: 1 });
        await settleTask(runtime, spawned.taskId);
        await waitForRecord(runtime, spawned.key, (row) => row.continuable === true);

        // The row's own token budget, now spent: the same gate the run phase applies.
        await runtime.harness.commit(async (tx) => {
          const record = (await tx.doc(SessionsDoc)).sessions[spawned.key];
          assert.ok(record !== undefined);
          record.budgetTokens = 1_000;
          record.usedTokens = 1_000;
        }, BACKGROUND_CONTEXT);
        const tokenRefused = await runtime.continueSession(spawned.key);
        assert.equal(tokenRefused.ok, false);
        if (!tokenRefused.ok) assert.match(tokenRefused.error, /token budget exhausted/);
        assert.equal(
          (await recordOf(runtime, spawned.key))?.continuable,
          true,
          "a refused resume must leave the pause in place, so the owner can fix the budget and retry",
        );

        await runtime.harness.commit(async (tx) => {
          const record = (await tx.doc(SessionsDoc)).sessions[spawned.key];
          assert.ok(record !== undefined);
          record.budgetTokens = null;
          record.usedTokens = 0;
          record.usdBudget = 0.01;
          record.costUsd = 0.02;
          record.costKnown = true;
        }, BACKGROUND_CONTEXT);
        const usdRefused = await runtime.continueSession(spawned.key);
        assert.equal(usdRefused.ok, false);
        if (!usdRefused.ok) assert.match(usdRefused.error, /USD budget exhausted/);

        // A budget stop is final: the gate fails before the model is ever called, and the row must
        // not offer a resume that would fail on the same gate.
        const doomed = await runtime.spawnSubagent({ task: "Doomed task", budgetTokens: 0 });
        const failed = await waitForRecord(runtime, doomed.key, (row) => row.state === "failed");
        assert.equal(failed.continuable, false);
        assert.match(failed.lastError ?? "", /token budget exhausted/);
        const doomedResume = await runtime.continueSession(doomed.key);
        assert.equal(doomedResume.ok, false);
        if (!doomedResume.ok) assert.match(doomedResume.error, /not resumable/);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
