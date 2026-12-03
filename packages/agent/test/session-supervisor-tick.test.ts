import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { readAuditEvents } from "@pi-phoenix/core";
import { SessionLeaseDoc, SessionsDoc, SubagentReportsDoc } from "../src/sessions/state.ts";
import {
  hangingRun,
  makeModels,
  makeTempConfig,
  open,
  recordOf,
  seedRecord,
  withDeadline,
} from "./session-supervisor-test-support.ts";

describe("Session supervisor tick (#126)", () => {
  it("nudges an idle session and reclaims a wedged one with a report that says why", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-supervisor-tick-"));
    try {
      const config = makeTempConfig(dir);
      const { faux, models } = makeModels();
      faux.setResponses([
        fauxAssistantMessage("supervisor: I am still here"),
        fauxAssistantMessage("ack"),
      ]);
      const runtime = await open(config, models);
      const now = Date.now();
      const minute = 60_000;
      const nudgedKey = "agent:main:subagent-quiet-for-six-minutes";
      const wedgedKey = "agent:main:subagent-batch1-security";
      await seedRecord(runtime, nudgedKey, {
        state: "running",
        phase: "awaiting-run",
        taskId: "41",
        lastActivityAt: now - 6 * minute,
        inFlightTools: 0,
        nudges: 0,
        lastNudgedAt: null,
      });
      await seedRecord(runtime, wedgedKey, {
        state: "running",
        phase: "awaiting-run",
        taskId: "42",
        turns: 1,
        usedTokens: 19_200_000,
        costUsd: 0.14,
        lastSummary: "pushed the branch, then went quiet",
        lastActivityAt: now - 20 * minute,
        inFlightTools: 0,
        nudges: 2,
        lastNudgedAt: now - 10 * minute,
      });

      const result = await runtime.supervisorTick(now);
      assert.deepEqual(result.nudged, [nudgedKey]);
      assert.deepEqual(result.reclaimed, [wedgedKey]);

      const nudged = await recordOf(runtime, nudgedKey);
      assert.equal(nudged?.state, "running", "a nudge is not a decision");
      assert.equal(nudged?.nudges, 1);
      assert.equal(nudged?.lastNudgedAt, now);
      const conversation = await runtime.harness.conversation(
        nudged?.conversationId ?? 0,
        BACKGROUND_CONTEXT,
      );
      const page = await conversation?.entries({}, 10, undefined, BACKGROUND_CONTEXT);
      const nudge = page?.items.find((item) => JSON.stringify(item).includes("session supervisor"));
      assert.ok(nudge, "the nudge must be delivered into the session's conversation");
      // The nudge is Phoenix speaking, not the owner (#126 review P2): a supervisor that rendered as
      // an unmarked owner turn would be the same forgery class as `subagent_steer`.
      assert.deepEqual(
        {
          source: (nudge.data as { source?: string } | undefined)?.source,
          reason: (nudge.data as { reason?: string } | undefined)?.reason,
        },
        { source: "system", reason: "session-supervisor" },
      );
      assert.match(
        JSON.stringify(nudge.model),
        /"content":"\[from system:session-supervisor\] \[session supervisor\]/,
        "the model sees who is asking",
      );

      const wedged = await recordOf(runtime, wedgedKey);
      assert.equal(wedged?.state, "failed");
      assert.equal(wedged?.lastError, "wedged: idle 20m, no in-flight tool, no state change");
      assert.equal(wedged?.phase, null);
      assert.equal(wedged?.turns, 1, "reclaiming does not erase what the session did");
      assert.equal(wedged?.usedTokens, 19_200_000);
      assert.equal(wedged?.costUsd, 0.14);
      assert.equal(wedged?.lastSummary, "pushed the branch, then went quiet");

      // A reclaim is never silent: the report is admitted, not merely stored.
      await runtime.harness.commit(async (tx) => {
        const reports = await tx.doc(SubagentReportsDoc);
        const report = reports.reports[`${wedgedKey}:task:42:reclaim`];
        assert.ok(report, "the reclaim must queue a report");
        assert.equal(report.status, "failed");
        assert.equal(
          report.summary,
          "Stopped: wedged: idle 20m, no in-flight tool, no state change",
        );
        assert.ok(report.deliveredAt);
        const submission = await tx.submissionByRequest(
          ROOT_CONVERSATION_ID,
          `report:${report.id}`,
        );
        assert.ok(submission, "the parent conversation must receive the reclaim report");
      }, BACKGROUND_CONTEXT);

      // Both decisions are audited.
      const audit = readAuditEvents(join(config.dataDir, "deploy-history.jsonl"), 10).filter(
        (event) => event.type === "session",
      );
      assert.deepEqual(
        audit.map((event) => (event.details as { action?: string } | undefined)?.action),
        ["reclaim", "nudge"],
      );

      // Idempotent: the next pass over the same clock finds nothing to do for the reclaimed row.
      const again = await runtime.supervisorTick(now);
      assert.deepEqual(again.reclaimed, []);
      assert.deepEqual(again.nudged, []);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never nudges a session with a tool in flight, however long the idle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-supervisor-inflight-"));
    try {
      const config = makeTempConfig(dir);
      const { models } = makeModels();
      const runtime = await open(config, models);
      const now = Date.now();
      const busyKey = "agent:main:subagent-running-a-two-hour-test";
      await seedRecord(runtime, busyKey, {
        state: "running",
        phase: "awaiting-run",
        taskId: "43",
        lastActivityAt: now - 120 * 60_000,
        inFlightTools: 1,
        nudges: 0,
      });

      const result = await runtime.supervisorTick(now);
      assert.deepEqual(result.nudged, []);
      const busy = await recordOf(runtime, busyKey);
      assert.equal(busy?.state, "running", "work in flight is not a wedge");
      assert.equal(busy?.nudges, 0);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("acts on nothing when the config disables it", async () => {
    // The pure decision is tested in core; this proves the runtime path honours `enabled` — i.e. the
    // assertions in the other tests are not passing by accident.
    const dir = mkdtempSync(join(tmpdir(), "phoenix-supervisor-disabled-"));
    try {
      const config = makeTempConfig(dir);
      const { models } = makeModels();
      const first = await open(config, models);
      const configPath = join(config.dataDir, "phoenix.config.json");
      const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
      parsed.sessions = { supervisor: { enabled: false } };
      writeFileSync(configPath, JSON.stringify(parsed, null, 2));
      await first.close();

      const runtime = await open(config, models);
      assert.equal(runtime.configStore.get().sessions?.supervisor?.enabled, false);
      const now = Date.now();
      const key = "agent:main:subagent-wedged-but-unwatched";
      await seedRecord(runtime, key, {
        state: "running",
        taskId: "44",
        lastActivityAt: now - 20 * 60_000,
        inFlightTools: 0,
        nudges: 2,
      });
      const result = await runtime.supervisorTick(now);
      assert.deepEqual(result, { nudged: [], reclaimed: [] });
      assert.equal((await recordOf(runtime, key))?.state, "running");
      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Supervisor decides on evidence of absence (#126 review P0-2, P1-1)", () => {
  it(
    "never nudges or reclaims a session whose run is live but silent",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "phoenix-live-run-"));
      try {
        const config = makeTempConfig(dir);
        const { faux, models } = makeModels();
        const hang = hangingRun();
        faux.setResponses([hang.step, hang.step, hang.step, hang.step]);
        const runtime = await open(config, models);
        try {
          const spawned = await runtime.spawnWarmSubagent({
            task: "CRASH-MID-RUN wait for the provider",
          });
          await hang.entered;

          // Twenty minutes of silence, two nudges already sent: by activity alone this is a wedge.
          const now = Date.now();
          await runtime.harness.commit(async (tx) => {
            const doc = await tx.doc(SessionsDoc);
            const record = doc.sessions[spawned.key];
            assert.ok(record);
            record.lastActivityAt = now - 20 * 60_000;
            record.inFlightTools = 0;
            record.nudges = 2;
            record.lastNudgedAt = now - 10 * 60_000;
          }, BACKGROUND_CONTEXT);

          const result = await withDeadline(
            runtime.supervisorTick(now),
            "the supervisor waited on a live run instead of leaving it alone",
          );
          assert.deepEqual(result, { nudged: [], reclaimed: [] }, "a live run is work");
          const after = await recordOf(runtime, spawned.key);
          assert.equal(after?.state, "running");
          assert.equal(after?.nudges, 2, "and it is not nagged either");
        } finally {
          hang.release();
          await runtime.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it(
    "re-checks activity and in-flight tools inside the reclaim commit (P1-3)",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "phoenix-reclaim-recheck-"));
      try {
        const config = makeTempConfig(dir);
        const { models } = makeModels();
        const runtime = await open(config, models);
        try {
          const fresh = "agent:main:subagent-just-worked";
          await seedRecord(runtime, fresh, {
            state: "running",
            phase: "awaiting-run",
            taskId: null,
            lastActivityAt: Date.now(),
            inFlightTools: 0,
            nudges: 2,
          });
          assert.equal(
            await runtime.reclaimSession(fresh, Date.now(), "wedged: test"),
            false,
            "a row that is active right now must not be reclaimed on a stale decision",
          );
          assert.equal((await recordOf(runtime, fresh))?.state, "running");

          const busy = "agent:main:subagent-inside-a-tool";
          await seedRecord(runtime, busy, {
            state: "running",
            phase: "awaiting-run",
            taskId: null,
            lastActivityAt: Date.now() - 60 * 60_000,
            inFlightTools: 1,
            nudges: 2,
          });
          assert.equal(await runtime.reclaimSession(busy, Date.now(), "wedged: test"), false);
          assert.equal((await recordOf(runtime, busy))?.state, "running");
        } finally {
          await runtime.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("leaves nothing live behind when it reclaims (P0-2)", { timeout: 30_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-reclaim-abort-"));
    try {
      const config = makeTempConfig(dir);
      const { models } = makeModels();
      const runtime = await open(config, models);
      try {
        const key = "agent:main:subagent-batch1-security";
        await seedRecord(runtime, key, {
          state: "running",
          phase: "awaiting-run",
          taskId: null,
          lastActivityAt: Date.now() - 20 * 60_000,
          inFlightTools: 0,
          nudges: 2,
          lastNudgedAt: Date.now() - 10 * 60_000,
        });
        const record = await recordOf(runtime, key);
        assert.ok(record);
        const conversation = await runtime.harness.conversation(
          record.conversationId,
          BACKGROUND_CONTEXT,
        );
        assert.ok(conversation);

        assert.equal(
          await runtime.reclaimSession(key, Date.now(), "wedged: idle 20m, no in-flight tool"),
          true,
        );
        const inspection = await runtime.harness.inspect(BACKGROUND_CONTEXT);
        assert.deepEqual(
          inspection.submissions.filter(
            (submission) => submission.conversationId === record.conversationId,
          ),
          [],
          "the run is aborted, not orphaned: an admitted nudge cannot start a run after the lease is gone",
        );
        await conversation.waitForIdle(BACKGROUND_CONTEXT);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Supervisor alarms reach the owner once (#126 review P1-5)", () => {
  it("reports a stale lease held by a hung tool exactly once", { timeout: 30_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-lease-alarm-"));
    try {
      const config = makeTempConfig(dir);
      const { models } = makeModels();
      const runtime = await open(config, models);
      try {
        const key = "agent:main:subagent-hung-shell";
        await seedRecord(runtime, key, {
          state: "running",
          phase: "awaiting-run",
          taskId: null,
          lastActivityAt: Date.now() - 60 * 60_000,
          inFlightTools: 1,
        });
        const expiredAt = Date.now() - 30_000;
        await runtime.harness.commit(async (tx) => {
          const lease = await tx.doc(SessionLeaseDoc);
          lease.lease = {
            holder: key,
            acquiredAt: expiredAt - 120_000,
            renewedAt: expiredAt - 120_000,
            expiresAt: expiredAt,
          };
        }, BACKGROUND_CONTEXT);

        const now = Date.now();
        await runtime.supervisorTick(now);
        await runtime.supervisorTick(now + 60_000);
        await runtime.supervisorTick(now + 120_000);

        const audit = readAuditEvents(join(config.dataDir, "deploy-history.jsonl"), 20).filter(
          (event) => (event.details as { action?: string } | undefined)?.action === "lease-stale",
        );
        assert.equal(audit.length, 1, "one alarm per stale lease, not one per tick");

        // …and it reaches the owner instead of only a log file.
        const main = await runtime.harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
        const page = await main?.entries({}, 40, undefined, BACKGROUND_CONTEXT);
        const raised = (page?.items ?? []).filter((item) =>
          JSON.stringify(item).includes("Staging lease of"),
        );
        assert.equal(raised.length, 1, "the owner hears about it once");
        const data = raised[0]?.data as { source?: string; reason?: string } | undefined;
        assert.deepEqual(
          { source: data?.source, reason: data?.reason },
          { source: "system", reason: "lease-stale" },
          "and it is not rendered as an owner turn",
        );
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Nudge accounting is about this idle stretch (#126 review P1-2)", () => {
  it("resets the count on real work, and when the warm worker is reused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-nudge-reset-"));
    try {
      const config = makeTempConfig(dir);
      const { models } = makeModels();
      const runtime = await open(config, models);
      try {
        const key = "agent:main:subagent-nudged-twice";
        await seedRecord(runtime, key, {
          state: "running",
          phase: "awaiting-run",
          taskId: null,
          lastActivityAt: Date.now() - 20 * 60_000,
          inFlightTools: 0,
          nudges: 2,
          lastNudgedAt: Date.now() - 10 * 60_000,
        });
        const record = await recordOf(runtime, key);
        assert.ok(record);
        // A tool actually ran: this is progress, so the next idle stretch starts with a clean slate.
        await runtime.noteSessionActivity(record.conversationId, 1);
        const reset = await recordOf(runtime, key);
        assert.equal(reset?.nudges, 0, "a session that did work is not one nudge from reclaim");
        assert.equal(reset?.lastNudgedAt, null);

        // The warm worker is reused for unrelated tasks, so its count must not carry over.
        const worker = await runtime.spawnWarmSubagent({ task: "first task" });
        await runtime.harness.commit(async (tx) => {
          const doc = await tx.doc(SessionsDoc);
          const row = doc.sessions[worker.key];
          assert.ok(row);
          row.state = "done";
          row.phase = null;
          row.nudges = 2;
          row.lastNudgedAt = Date.now();
        }, BACKGROUND_CONTEXT);
        const reused = await runtime.spawnWarmSubagent({ task: "second task" });
        assert.equal(reused.nudges, 0, "a fresh task starts with no nudges carried over");
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
