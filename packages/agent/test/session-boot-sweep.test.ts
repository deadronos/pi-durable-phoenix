import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { WORKER_SESSION_KEY, readAuditEvents } from "@pi-phoenix/core";
import { SessionLeaseDoc, SubagentReportsDoc } from "../src/sessions/state.ts";
import {
  crashMidRun,
  makeModels,
  makeTempConfig,
  open,
  recordOf,
  seedRecord,
  waitFor,
} from "./session-supervisor-test-support.ts";

describe("Session boot sweep (#126)", () => {
  it("marks sessions left running by a dead process interrupted, keeps their accounting and reports why", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-boot-sweep-"));
    try {
      const config = makeTempConfig(dir);
      const first = makeModels();
      first.faux.setResponses([
        fauxAssistantMessage("main reads the sweep report"),
        fauxAssistantMessage("main acknowledged"),
      ]);
      const boot = await open(config, first.models);
      const wedged = "agent:main:subagent-batch1-security";
      await seedRecord(boot, wedged, {
        state: "running",
        phase: "awaiting-run",
        taskId: "7",
        turns: 3,
        usedTokens: 19_200_000,
        costUsd: 0.14,
        costKnown: true,
        lastSummary: "pushed the second commit, then went quiet",
        lastActivityAt: Date.now() - 82 * 60_000,
        inFlightTools: 0,
      });
      await seedRecord(boot, "agent:main:subagent-waiting", {
        state: "waiting",
        phase: "awaiting-run",
        taskId: "8",
        turns: 1,
      });
      await seedRecord(boot, "agent:main:subagent-finished", {
        state: "done",
        phase: null,
        taskId: "9",
        turns: 4,
        lastSummary: "finished before the restart",
      });
      await boot.harness.commit(async (tx) => {
        const lease = await tx.doc(SessionLeaseDoc);
        lease.lease = {
          holder: wedged,
          acquiredAt: Date.now() - 60_000,
          renewedAt: Date.now() - 60_000,
          expiresAt: Date.now() + 60_000,
        };
      }, BACKGROUND_CONTEXT);
      await boot.close();

      const second = makeModels();
      second.faux.setResponses([fauxAssistantMessage("main reads the sweep report")]);
      const reopened = await open(config, second.models);
      try {
        const swept = await recordOf(reopened, wedged);
        assert.equal(swept?.state, "interrupted");
        assert.equal(swept?.continuable, true);
        assert.equal(swept?.phase, null, "a terminal write must not leave a phase behind");
        assert.equal(swept?.lastError, "interrupted by restart while running");
        assert.equal(swept?.turns, 3, "the work that did happen is not erased");
        assert.equal(swept?.usedTokens, 19_200_000);
        assert.equal(swept?.costUsd, 0.14);
        assert.equal(swept?.lastSummary, "pushed the second commit, then went quiet");
        assert.equal(swept?.inFlightTools, 0);
        assert.equal(
          (await reopened.leaseStatus()).holder,
          null,
          "an orphan's lease must not block the next worker",
        );

        const waiting = await recordOf(reopened, "agent:main:subagent-waiting");
        assert.equal(waiting?.state, "interrupted");
        assert.equal(waiting?.lastError, "interrupted by restart while waiting");

        const finished = await recordOf(reopened, "agent:main:subagent-finished");
        assert.equal(finished?.state, "done", "a settled row is not evidence of a lost process");
        assert.equal(finished?.lastSummary, "finished before the restart");

        // The reclaim is never silent: the report a settle would have delivered is admitted.
        await reopened.harness.commit(async (tx) => {
          const reports = await tx.doc(SubagentReportsDoc);
          const report = reports.reports[`${wedged}:task:7:sweep`];
          assert.ok(report, "the sweep must queue a report");
          assert.equal(report.status, "interrupted");
          assert.match(report.summary, /subagent_continue/);
          assert.match(report.summary, /interrupted by restart/);
          assert.ok(report.deliveredAt, "the report must be admitted, not only stored");
          const submission = await tx.submissionByRequest(
            ROOT_CONVERSATION_ID,
            `report:${report.id}`,
          );
          assert.ok(submission, "the parent must receive the sweep report");
        }, BACKGROUND_CONTEXT);

        // Idempotent: a second sweep finds nothing to do and duplicates no report.
        const again = await reopened.sweepOrphanedSessions();
        assert.deepEqual(again, { swept: [], reports: 0 });
      } finally {
        await reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Boot sweep decides on live task state (#126 review P0-1)", () => {
  it(
    "reports an uncertain unsafe tool outcome and does not replay either call",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "phoenix-unsafe-tool-recovery-"));
      try {
        const config = makeTempConfig(dir);
        assert.equal(crashMidRun(dir, "tool").signal, "SIGKILL");
        assert.equal(readFileSync(join(dir, "effects"), "utf8"), "completed\ninterrupted\n");
        const { faux, models } = makeModels();
        let sawUncertainResult = false;
        faux.setResponses([
          (context) => {
            sawUncertainResult ||= context.messages.some(
              (message) =>
                message.role === "toolResult" &&
                JSON.stringify(message.content).includes("interrupted and may have partially run"),
            );
            return fauxAssistantMessage("recovered");
          },
        ]);
        const runtime = await open(config, models);
        try {
          assert.ok(
            await waitFor(
              async () => (await recordOf(runtime, WORKER_SESSION_KEY))?.state === "done",
            ),
          );
          assert.equal(sawUncertainResult, true);
          assert.equal(readFileSync(join(dir, "effects"), "utf8"), "completed\ninterrupted\n");
          const worker = await recordOf(runtime, WORKER_SESSION_KEY);
          assert.match(
            worker?.lastSummary ?? "",
            /Resumed after restart.*Outcome unknown for crash_probe_interrupted/,
          );
        } finally {
          await runtime.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it(
    "resumes a run the last process left unfinished instead of failing it",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "phoenix-resume-after-crash-"));
      try {
        const config = makeTempConfig(dir);
        const crashed = crashMidRun(dir);
        assert.equal(crashed.signal, "SIGKILL", "the fixture must die mid-run, not exit cleanly");
        assert.ok(
          existsSync(join(dir, "in-flight")),
          "the crash must land inside a provider request",
        );

        const { faux, models } = makeModels();
        faux.setResponses([fauxAssistantMessage("resumed answer"), fauxAssistantMessage("ack")]);
        const runtime = await open(config, models);
        try {
          const key = WORKER_SESSION_KEY;
          const atBoot = await recordOf(runtime, key);
          assert.equal(atBoot?.state, "running", "a live task is not evidence of orphaning");
          assert.equal(typeof atBoot?.restartRecovery?.at, "number");
          const audit = readAuditEvents(join(config.dataDir, "deploy-history.jsonl"), 20);
          assert.ok(
            audit.some((event) => event.summary.includes(`recovered after restart for ${key}`)),
          );
          assert.doesNotMatch(atBoot?.lastError ?? "", /interrupted by restart/);
          assert.deepEqual(
            await runtime.sweepOrphanedSessions(),
            { swept: [], reports: 0 },
            "the sweep must not release a lease it did not orphan",
          );

          const settled = await waitFor(async () => {
            const current = await recordOf(runtime, key);
            return current?.state === "done" || current?.state === "failed";
          });
          assert.ok(settled, "the resumed run must settle in this process");
          const resumed = await recordOf(runtime, key);
          assert.equal(resumed?.state, "done", resumed?.lastError ?? "resumed run failed");
          assert.equal(resumed?.turns, 1, "the resumed run accounts for itself");
          assert.ok((resumed?.usedTokens ?? 0) > 0, "tokens are not frozen at the crash");
          assert.match(resumed?.lastSummary ?? "", /Resumed after restart.*resumed answer/);
          assert.doesNotMatch(
            resumed?.lastError ?? "",
            /interrupted by restart/,
            "the real outcome replaces the false failure",
          );
          // P1-4: a crash can drop `afterTool` (the harness skips the hooks past its restart limit), so
          // the run phase zeroes the counter when it starts. The supervisor is not muted afterwards.
          assert.equal(resumed?.inFlightTools, 0);

          await runtime.harness.commit(async (tx) => {
            const reports = await tx.doc(SubagentReportsDoc);
            const ids = Object.keys(reports.reports);
            assert.ok(
              ids.every((id) => !id.endsWith(":sweep")),
              "a resumable session gets no sweep report",
            );
            assert.ok(
              ids.some(
                (id) => id.endsWith(`:task:${String(resumed?.taskId)}`) || /:task:\d+$/.test(id),
              ),
              "the run's own report is what the parent receives",
            );
          }, BACKGROUND_CONTEXT);
        } finally {
          await runtime.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("does not sweep at all when the supervisor is disabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-sweep-disabled-"));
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
      try {
        await seedRecord(runtime, "agent:main:subagent-orphan", {
          state: "running",
          taskId: null,
          lastActivityAt: Date.now() - 60 * 60_000,
        });
        assert.deepEqual(await runtime.sweepOrphanedSessions(), { swept: [], reports: 0 });
        assert.equal((await recordOf(runtime, "agent:main:subagent-orphan"))?.state, "running");
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
