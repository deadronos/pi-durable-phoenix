import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  AgentDoc,
  type JsonObject,
  ROOT_CONVERSATION_ID,
  type TaskId,
} from "@earendil-works/pi-durable";
import {
  type AgentConfig,
  MAIN_SESSION_KEY,
  type SessionRecord,
  sessionIsContinuable,
} from "@pi-phoenix/core";
import { SessionLeaseDoc, SessionsDoc, SubagentReportsDoc } from "../src/sessions/state.ts";
import { decideSupervisorAction } from "../src/sessions/supervisor-policy.ts";
import { createPhoenixRuntime } from "../src/runtime.ts";

/**
 * #141: a subagent that stops at its tool-round cap is *paused*, not broken.
 *
 * The cap is the conversation's `maxTurns`, which counts tool rounds — so `maxTurns: 1` plus a
 * tool-calling first response reaches it deterministically. These tests drive the real runtime with
 * a fake provider, like the existing session tests, because the bug lived in the settle path and a
 * unit test of a pure helper would have passed while the row still said `failed`.
 */
function makeTempConfig(rootDir: string): AgentConfig {
  const dataDir = join(rootDir, "data");
  const liveDir = join(rootDir, "slots", "blue");
  const stagingDir = join(rootDir, "slots", "green");
  const workspaceDir = join(rootDir, "workspace");
  for (const dir of [dataDir, liveDir, stagingDir, workspaceDir])
    mkdirSync(dir, { recursive: true });
  return {
    telegramBotToken: "",
    allowedTelegramUserId: 12345,
    provider: "faux",
    modelId: "faux-1",
    dataDir,
    liveDir,
    stagingDir,
    workspaceDir,
    slot: "blue",
    generation: 1,
    heartbeatIntervalMs: 500,
    headless: true,
  };
}

type Runtime = Awaited<ReturnType<typeof createPhoenixRuntime>>;

function makeModels() {
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

/** One tool round: the model calls a registered no-op tool, so the run needs a second model call. */
function toolRound(tool = "current_time", args: JsonObject = {}) {
  return fauxAssistantMessage(fauxToolCall(tool, args), { stopReason: "toolUse" });
}

async function settleTask(runtime: Runtime, taskId: string | null): Promise<void> {
  assert.ok(taskId !== null);
  await runtime.harness.waitForTask(Number(taskId) as TaskId, BACKGROUND_CONTEXT);
  await runtime.harness.waitForIdle(BACKGROUND_CONTEXT);
}

async function recordOf(runtime: Runtime, key: string): Promise<SessionRecord | undefined> {
  return (await runtime.sessions()).find((row) => row.key === key);
}

async function waitForRecord(
  runtime: Runtime,
  key: string,
  done: (record: SessionRecord) => boolean,
  timeoutMs = 8_000,
): Promise<SessionRecord> {
  const deadline = Date.now() + timeoutMs;
  let record = await recordOf(runtime, key);
  while (Date.now() < deadline) {
    if (record !== undefined && done(record)) return record;
    await new Promise((resolve) => setTimeout(resolve, 25));
    record = await recordOf(runtime, key);
  }
  assert.ok(record !== undefined, `session ${key} disappeared`);
  assert.fail(
    `session ${key} never reached the expected state; last was ${record.state} ` +
      `(continuable=${String(record.continuable)}, lastError=${record.lastError ?? "none"})`,
  );
}

function reportFor(runtime: Runtime, key: string) {
  return runtime.harness
    .snapshot(SubagentReportsDoc, BACKGROUND_CONTEXT)
    .then((doc) => Object.values(doc?.reports ?? {}).find((report) => report.key === key));
}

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

/** A paused row: `failed` + `continuable`, idle for hours, with no task that can settle it. */
async function seedPaused(
  runtime: Runtime,
  key: string,
  over: Partial<SessionRecord> = {},
): Promise<SessionRecord> {
  const holder = await runtime.createChatSession({ title: "seed holder" });
  await runtime.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const template = doc.sessions[MAIN_SESSION_KEY];
    assert.ok(template);
    delete doc.sessions[holder.key];
    doc.sessions[key] = {
      ...template,
      key,
      kind: "task",
      conversationId: holder.conversationId,
      state: "failed",
      phase: null,
      taskId: null,
      continuable: true,
      turns: 3,
      lastSummary: "Stopped at 4 turns — resumable: subagent_continue " + key,
      lastError: null,
      lastActivityAt: Date.now() - 3 * 60 * 60 * 1000,
      updatedAt: Date.now() - 3 * 60 * 60 * 1000,
      ...over,
    };
  }, BACKGROUND_CONTEXT);
  const record = await recordOf(runtime, key);
  assert.ok(record !== undefined);
  return record;
}

describe("The resume path on rows the tasks did not create (#141 review)", () => {
  it("a steer clears the resume flag, so a running row is never advertised as continuable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-continue-steer-"));
    try {
      const config = makeTempConfig(dir);
      const { faux, models } = makeModels();
      faux.setResponses([
        toolRound(),
        fauxAssistantMessage("report received"),
        fauxAssistantMessage("kept going after the steer"),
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

        const steered = await runtime.steerSession(spawned.key, "keep going from here");
        assert.equal(steered.ok, true, steered.error ?? "steer failed");
        const row = await waitForRecord(runtime, spawned.key, (r) => r.state === "running");
        assert.equal(
          row.continuable,
          false,
          "a running row must not keep advertising a resume it cannot honour",
        );
        const second = await runtime.continueSession(spawned.key);
        assert.equal(second.ok, false, "a steer woke the row; a second run would run twice");
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resumes a paused warm worker with per-run accounting and its cap intact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-continue-warm-"));
    try {
      const config = makeTempConfig(dir);
      const { faux, models } = makeModels();
      faux.setResponses([
        toolRound(),
        fauxAssistantMessage("report received"),
        fauxAssistantMessage("warm run resumed"),
        fauxAssistantMessage("report received again"),
      ]);
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const warm = await runtime.spawnWarmSubagent({ task: "Warm capped task", maxTurns: 1 });
        await settleTask(runtime, warm.taskId);
        await waitForRecord(runtime, warm.key, (row) => row.continuable === true);
        assert.equal((await recordOf(runtime, warm.key))?.kind, "worker");

        // The warm conversation's usage is cumulative, so a resume must reset it per run (#114) —
        // otherwise this row would be refused for a budget the *previous* task spent.
        await runtime.harness.commit(async (tx) => {
          const record = (await tx.doc(SessionsDoc)).sessions[warm.key];
          assert.ok(record !== undefined);
          record.budgetTokens = 1_000;
          record.usedTokens = 999_999;
        }, BACKGROUND_CONTEXT);

        const resumed = await runtime.continueSession(warm.key);
        assert.equal(resumed.ok, true, resumed.ok ? "" : resumed.error);
        if (!resumed.ok) return;
        assert.equal(resumed.record.usedTokens, 0, "a warm resume starts a fresh run's accounting");
        const agent = await runtime.harness.snapshot(
          AgentDoc,
          warm.conversationId,
          BACKGROUND_CONTEXT,
        );
        assert.equal(agent?.maxTurns, 1, "the caller's round cap survives the resume");

        const finished = await waitForRecord(runtime, warm.key, (row) => row.state !== "running");
        assert.equal(finished.state, "done", finished.lastSummary ?? "warm resume failed");
        assert.match(finished.lastSummary ?? "", /warm run resumed/);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("The supervisor ignores a paused session (#141)", () => {
  it("is not a supervisor candidate: the tick neither nudges nor reclaims it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-paused-supervisor-"));
    try {
      const config = makeTempConfig(dir);
      const { models } = makeModels();
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const key = "agent:main:subagent-paused-idle";
        const paused = await seedPaused(runtime, key);
        const now = Date.now();

        // Predicate 1, pure: "is something executing now?" — a paused row is not.
        assert.deepEqual(decideSupervisorAction(paused, now), {
          kind: "none",
          reason: "not-running",
        });
        // Even three hours idle, an hour past the reclaim window.
        const late = now + 3 * 60 * 60 * 1000;
        assert.equal(decideSupervisorAction(paused, late).kind, "none");

        // The same answer through the real pass, which is what actually nudges and reclaims.
        const pass = await runtime.supervisorTick(late);
        assert.deepEqual(pass, { nudged: [], reclaimed: [] });
        const after = await recordOf(runtime, key);
        assert.equal(after?.state, "failed");
        assert.equal(after?.continuable, true, "the supervisor must not clear the resume path");
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("survives the boot sweep: a restart leaves it paused and resumable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-paused-boot-"));
    try {
      const config = makeTempConfig(dir);
      const key = "agent:main:subagent-paused-kernel";
      const first = makeModels();
      first.faux.setResponses([fauxAssistantMessage("irrelevant")]);
      const boot = await createPhoenixRuntime({
        config,
        models: first.models,
        onSwapRequested: () => undefined,
      });
      const paused = await seedPaused(boot, key);
      await boot.close();

      const second = makeModels();
      const rebooted = await createPhoenixRuntime({
        config,
        models: second.models,
        onSwapRequested: () => undefined,
      });
      try {
        // Predicate 2, the sweep's "can anything still settle this row?": the sweep only looks at
        // rows that claim to be busy, so a paused row is neither kept nor swept — it is left alone.
        const swept = await rebooted.sweepOrphanedSessions();
        assert.deepEqual(swept, { swept: [], reports: 0 });

        // An orphaned delegated run becomes independently resumable after a restart (#147).
        const stale = "agent:main:subagent-stale-flag";
        await seedPaused(rebooted, stale, { state: "running", phase: "awaiting-run" });
        const staleSwept = await rebooted.sweepOrphanedSessions();
        assert.deepEqual(staleSwept.swept, [stale]);
        const staleRow = await recordOf(rebooted, stale);
        assert.equal(staleRow?.state, "interrupted");
        assert.equal(staleRow?.continuable, true);

        const after = await recordOf(rebooted, key);
        assert.equal(after?.state, "failed");
        assert.equal(after?.continuable, true, "a restart must leave the resume path open");
        assert.equal(after?.lastError, null, "a pause must not become an interruption");
        assert.match(after?.lastSummary ?? "", /resumable: subagent_continue/);
        assert.equal(sessionIsContinuable(after ?? paused), true);

        // And it is still resumable after the reboot: a paused row is durable, not dead.
        const resumed = await rebooted.continueSession(key);
        assert.equal(resumed.ok, true, resumed.ok ? "" : resumed.error);
        if (resumed.ok) assert.equal(resumed.record.state, "running");
      } finally {
        await rebooted.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Closing a session that a resume moves underneath it (#144 review)", () => {
  it("retries once and closes the task that is actually there", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-session-close-race-"));
    try {
      const config = makeTempConfig(dir);
      const { models } = makeModels();
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const key = "agent:main:subagent-close-race";
        await seedPaused(runtime, key);
        let moved = false;
        const result = await runtime.closeSession(
          key,
          { reason: "race test" },
          {
            afterRead: async () => {
              if (moved) return;
              moved = true;
              // The row changes between close's read and its commit — the shape a `subagent_continue`
              // produces. The first commit must not claim success; the retry must close what is here.
              await runtime.harness.commit(async (tx) => {
                const row = (await tx.doc(SessionsDoc)).sessions[key];
                assert.ok(row);
                row.taskId = "424242";
                row.state = "running";
                row.continuable = false;
              }, BACKGROUND_CONTEXT);
            },
          },
        );
        assert.equal(result.ok, true, result.error ?? "close should converge on the retry");
        const after = await recordOf(runtime, key);
        assert.equal(after?.state, "done");
        assert.equal(after?.continuable, false);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports what it observed, not what it assumed, when the row keeps moving", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-session-close-race-2-"));
    try {
      const config = makeTempConfig(dir);
      const { models } = makeModels();
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const key = "agent:main:subagent-close-race-2";
        await seedPaused(runtime, key);
        let task = 1000;
        const result = await runtime.closeSession(
          key,
          { reason: "race test" },
          {
            afterRead: async () => {
              task += 1;
              await runtime.harness.commit(async (tx) => {
                const row = (await tx.doc(SessionsDoc)).sessions[key];
                assert.ok(row);
                row.taskId = String(task);
                row.state = "running";
              }, BACKGROUND_CONTEXT);
            },
          },
        );
        assert.equal(result.ok, false, "a row that keeps moving is not closed");
        const message = result.error ?? "";
        assert.match(message, /was not closed/);
        assert.match(message, /it is now running \(task \d+\)/, message);
        const after = await recordOf(runtime, key);
        assert.equal(after?.state, "running", "the failed close must not mark it done");
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("A refused resume changes nothing (#144 review P1-1)", () => {
  it("does not zero a warm worker's accounting when the staging lease is held elsewhere", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-resume-refused-"));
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
        const warm = await runtime.spawnWarmSubagent({ task: "Warm capped task", maxTurns: 1 });
        await settleTask(runtime, warm.taskId);
        await waitForRecord(runtime, warm.key, (row) => row.continuable === true);

        // A resume would reset the worker's per-run accounting — but only if it actually starts.
        await runtime.harness.commit(async (tx) => {
          const record = (await tx.doc(SessionsDoc)).sessions[warm.key];
          assert.ok(record !== undefined);
          record.usedTokens = 5_117;
          record.costUsd = 0.42;
          const lease = await tx.doc(SessionLeaseDoc);
          lease.lease = {
            holder: "agent:main:subagent-other-writer",
            acquiredAt: Date.now(),
            renewedAt: Date.now(),
            expiresAt: Date.now() + 60_000,
          };
        }, BACKGROUND_CONTEXT);

        const refused = await runtime.continueSession(warm.key);
        assert.equal(refused.ok, false, "a foreign lease holder must refuse the resume");
        assert.match(refused.ok ? "" : refused.error, /staging lease is held by/);

        const after = await recordOf(runtime, warm.key);
        assert.equal(after?.usedTokens, 5_117, "a refusal must not zero the accounting it refused");
        assert.equal(after?.costUsd, 0.42);
        assert.equal(after?.state, "failed");
        assert.equal(after?.continuable, true, "a refused resume leaves the row resumable");
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
