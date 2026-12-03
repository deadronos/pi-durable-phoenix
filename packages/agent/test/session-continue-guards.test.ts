import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc } from "@earendil-works/pi-durable";
import { sessionIsContinuable } from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";
import { SessionLeaseDoc, SessionsDoc } from "../src/sessions/state.ts";
import { decideSupervisorAction } from "../src/sessions/supervisor-policy.ts";
import {
  makeModels,
  makeTempConfig,
  recordOf,
  seedPaused,
  settleTask,
  toolRound,
  waitForRecord,
} from "./session-continue-test-support.ts";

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
