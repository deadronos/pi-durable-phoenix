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
  type RunningTask,
  type TaskId,
  type TaskRuntime,
} from "@earendil-works/pi-durable";
import { MAIN_SESSION_KEY } from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";
import { createSubagentTask, type SubagentTaskInput } from "../src/sessions.ts";
import {
  boundReportSummary,
  SUBAGENT_REPLY_CONTRACT,
  SUBAGENT_REPORT_SUMMARY_CHARS,
} from "../src/sessions/reports.ts";
import { SessionLeaseDoc, SessionsDoc, SubagentReportsDoc } from "../src/sessions/state.ts";
import { makeTempConfig } from "./sessions-test-support.ts";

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
