import {
  defineTask,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  SubmissionSettled,
  UsageDoc,
} from "@earendil-works/pi-durable";
import { normalizeSessionPhase } from "@pi-phoenix/core";
import { controlUiInputEntry } from "../control-ui/provenance.ts";
import { budgetStopReason, usageTotals } from "./budget.ts";
import {
  COMPLETED,
  isActive,
  LEASE_RECHECK_MS,
  LEASE_TTL_MS,
  leaseHeldByOther,
  releaseLease,
} from "./lease.ts";
import { admitReport, boundReportSummary, taskWithDeliveryContract } from "./reports.ts";
import { SessionLeaseDoc, SessionsDoc, SubagentReportsDoc, type SubagentReport } from "./state.ts";
import type { SubagentCheckpoint, SubagentTaskDeps } from "./types.ts";

export type SubagentTaskInput = { key: string; resume?: boolean };

/** Run and account for one worker submission. All task state stays in the harness. */
export function createSubagentTask(deps: SubagentTaskDeps) {
  return defineTask<SubagentTaskInput, SubagentCheckpoint, null>({
    name: "phoenix.subagent",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        const current = (await runtime.snapshot(SessionsDoc, context))?.sessions[task.input.key];
        const conversation =
          current === undefined
            ? undefined
            : await runtime.conversation(current.conversationId, context);
        const main = await runtime.conversation(ROOT_CONVERSATION_ID, context);
        const taskId = String(runtime.taskId);
        await runtime.commit(async (tx) => {
          const sessions = (await tx.doc(SessionsDoc)).sessions;
          const record = sessions[task.input.key];
          const lease = await tx.doc(SessionLeaseDoc);
          if (record?.taskId !== taskId) return COMPLETED;
          if (!isActive(record.state)) {
            releaseLease(lease, record.key);
            return COMPLETED;
          }
          const now = runtime.now();

          // Budgets end a session hard; a round cap does not (#141, which used to compare the
          // *run count* `turns` against a cap that is applied as the conversation's tool rounds).
          const budgetStop = budgetStopReason(record, {
            tokens: deps.defaultBudgetTokens,
            usd: deps.defaultUsdBudget,
          });
          if (budgetStop !== null || conversation === undefined) {
            const reason = budgetStop ?? "conversation missing";
            const report: SubagentReport = {
              id: `${record.key}:task:${taskId}`,
              key: record.key,
              status: "failed",
              summary: `Stopped: ${reason}`,
              createdAt: now,
              deliveredAt: null,
            };
            await admitReport(tx, main, report, now);
            record.state = "failed";
            // A budget stop is final: resuming it would fail on the same gate again.
            record.continuable = false;
            normalizeSessionPhase(record);
            record.lastError = reason;
            record.updatedAt = now;
            releaseLease(lease, record.key);
            return COMPLETED;
          }

          // A resume continues the conversation, and the harness only accepts a `continue` while the
          // conversation is idle (`ConversationBusy` otherwise) — a steer or a queued follow-up can
          // hold it at this instant. Wait the way the lease wait does instead of faulting the task
          // with a run that a retry would have survived (#141).
          if (task.input.resume === true) {
            const live = await tx.doc(LiveDoc, record.conversationId);
            if (live.run !== undefined) {
              record.state = "waiting";
              record.lastError = "waiting for the conversation's current run to finish";
              record.updatedAt = now;
              return {
                status: "sleeping",
                until: now + LEASE_RECHECK_MS,
                checkpoint: { phase: "run" },
              };
            }
          }

          // Read-only workers never take the write lease: the lease stops two *writers* colliding, and
          // serialising pure readers is why "parallel" reviews ran one at a time (#101).
          if (
            record.readOnly !== true &&
            (await leaseHeldByOther(tx, lease.lease, sessions, record.key, now))
          ) {
            record.state = "waiting";
            record.lastError = `waiting for the staging lease held by ${lease.lease.holder ?? "another session"}`;
            record.updatedAt = now;
            return {
              status: "sleeping",
              until: now + LEASE_RECHECK_MS,
              checkpoint: { phase: "run" },
            };
          }

          // Use the existing IDs so a stored v1 task can find an input admitted by the old runtime.
          const runKey = `run:${taskId}:${String(record.turns)}`;
          if (task.input.resume === true) {
            // #141: a continue starts a run on the context as it stands, so the tool results of the
            // round that hit the cap are what the model answers — no user message is invented, and
            // the harness carries the failed run's `first` entry into this run's history.
            await conversation.admit(tx, {
              type: "continue",
              requestId: `subagent:${record.key}:${taskId}:resume:${String(record.turns)}`,
              notify: { taskId: runtime.taskId, key: runKey },
            });
          } else {
            await conversation.admit(tx, {
              type: "input",
              // #234: the reply limit is part of the brief, not something the worker discovers
              // after its report was already cut.
              content: taskWithDeliveryContract(record.task),
              requestId: `subagent:${record.key}:${taskId}:${String(record.turns)}`,
              entry: controlUiInputEntry("subagent"),
              whenBusy: "followUp",
              notify: { taskId: runtime.taskId, key: runKey },
            });
          }
          if (record.readOnly !== true) {
            lease.lease = {
              holder: record.key,
              acquiredAt: lease.lease.holder === record.key ? lease.lease.acquiredAt : now,
              renewedAt: now,
              expiresAt: now + LEASE_TTL_MS,
            };
          }
          record.state = "running";
          record.lastError = null;
          // The row is executing again, so the pause flag must not survive into this run (#141).
          record.continuable = false;
          record.updatedAt = now;
          // No tool from a previous run can be in flight here (#126 review P1-4): the harness drops
          // the `afterTool` hook past `settings.restartLimit` and on a non-salvageable cut-off, so a
          // crash mid-tool could leave the counter at 1 forever — and `inFlightTools > 0` mutes the
          // supervisor entirely, which is the worst failure mode this feature has. Starting a run is
          // exactly the moment to prove the count is zero.
          record.inFlightTools = 0;
          return {
            status: "sleeping",
            signals: [SubmissionSettled.key(runKey)],
            checkpoint: { phase: "afterRun", key: runKey },
          };
        }, context);
      },

      afterRun: async (task, runtime, context) => {
        try {
          const taskId = String(runtime.taskId);
          const current = (await runtime.snapshot(SessionsDoc, context))?.sessions[task.input.key];
          const conversationId = current?.conversationId ?? runtime.conversationId;
          // A steer admitted just before the run ended can start a follow-up in the same worker.
          // Include that ordinary work in the staging lease lifetime as well.
          if (current?.taskId === taskId && isActive(current.state)) {
            const worker = await runtime.conversation(conversationId, context);
            await worker?.waitForIdle(context);
          }
          const settledState = await runtime.readSignal(
            SubmissionSettled,
            task.state.checkpoint.key,
            context,
          );
          let summary = "Run did not settle before the task resumed";
          let failed = true;
          // #141: a run that stopped at its tool-round cap is paused, not broken. The conversation
          // still holds its work and the harness's `continue` resumes on the round's results, so the
          // row says so and keeps the resume path open instead of reporting a failure.
          let continuable = false;
          if (settledState?.kind === "value") {
            const settled = settledState.value;
            // A `continue` settles like an input: `done` with an answer, `unanswered` otherwise.
            if (settled.status === "done") {
              failed = false;
              summary =
                settled.answer === undefined
                  ? ""
                  : await deps.readAssistantText(conversationId, settled.answer, context);
            } else if (settled.status === "unanswered" && settled.reason === "turn_limit") {
              // `detail` is the harness's own count ("1 turn" / "12 turns") — do not guess one.
              const rounds = typeof settled.detail === "string" ? settled.detail : "its turn cap";
              continuable = true;
              summary = `Stopped at ${rounds} — resumable: subagent_continue ${task.input.key}`;
            } else if (settled.status === "unanswered") {
              summary = `Run ended unanswered (${settled.reason})`;
            }
          }

          const usageState = await runtime.snapshot(UsageDoc, conversationId, context);
          const totals = usageTotals(usageState as Parameters<typeof usageTotals>[0]);
          const main = await runtime.conversation(ROOT_CONVERSATION_ID, context);
          let settledKey: string | undefined;
          await runtime.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);
            const record = sessions.sessions[task.input.key];
            if (record?.taskId !== taskId) return COMPLETED;
            const lease = await tx.doc(SessionLeaseDoc);
            // Old runtimes stored accounting before settling. Their persisted report is recovered at boot.
            if (!isActive(record.state)) {
              releaseLease(lease, record.key);
              return COMPLETED;
            }
            const now = runtime.now();
            const recovery = record.restartRecovery;
            let restartNotice = "";
            if (recovery?.taskId === taskId) {
              restartNotice = "Resumed after restart. ";
              if (recovery.uncertainTools.length > 0) {
                restartNotice += `Outcome unknown for ${recovery.uncertainTools.join(", ")}. Verify before retrying. `;
              }
            }
            const report: SubagentReport = {
              id: `${record.key}:task:${taskId}`,
              key: record.key,
              status: failed ? "failed" : "done",
              summary: boundReportSummary(
                restartNotice + (summary === "" ? "(no output)" : summary),
              ),
              createdAt: now,
              deliveredAt: null,
              ...(continuable ? { continuable: true } : {}),
            };
            await admitReport(tx, main, report, now);
            record.state = report.status;
            record.continuable = continuable;
            normalizeSessionPhase(record);
            record.turns += 1;
            record.usedTokens = totals.tokens;
            record.costUsd = totals.costUsd;
            record.costKnown = totals.costKnown;
            record.lastSummary = report.summary;
            // A pause is not a failure: the dashboard labels `lastError` as "Failure", and the pause
            // already speaks through `lastSummary` (#141).
            record.lastError = failed && continuable !== true ? report.summary : null;
            record.updatedAt = now;
            releaseLease(lease, record.key);
            settledKey = record.key;
            return COMPLETED;
          }, context);
          if (settledKey !== undefined && deps.afterSettled !== undefined) {
            await deps.afterSettled(settledKey);
          }
        } catch (err) {
          // The worker already did the work. If settling throws, the run must still be accounted for
          // and the lease released, or the session parks at `running` with turns=0 holding the lease
          // until TTL expiry — exactly what the desktop-demo session did (#101).
          //
          // Accounting alone is not enough (#150). The settle commit admits its report *inside* the
          // commit that threw, so the rollback takes the admission with it and the owner is never
          // told: the run shows up only on the dashboard row. Every other failure path in this file
          // reports (the boot sweep, the supervisor reclaim, the budget stop), so this was the one
          // way a run that spent tokens and wrote to the staging slot vanished without a word.
          const message = err instanceof Error ? err.message : String(err);
          const taskId = String(runtime.taskId);
          const reportId = `${task.input.key}:task:${taskId}:settle-failed`;
          const main = await runtime.conversation(ROOT_CONVERSATION_ID, context);
          // The admission gets its own commit, stored before the accounting one: an admission writes
          // before the record does, and a commit may not read a table after its first write — so the
          // admit has to be the first write of its own commit (as in `sweepOrphanedSessions`). One
          // commit per concern also keeps the two independent: a rejection here must not roll the
          // accounting back, and must never mask the error being reported, so it is swallowed.
          await runtime
            .commit(async (tx) => {
              const reports = await tx.doc(SubagentReportsDoc);
              // The catch can run more than once for one task (a retried invocation, a crash between
              // these two commits), so the report is admitted once, by its own id: a settle that got
              // as far as writing the normal report never reaches here with a fresh row anyway.
              if (reports.reports[reportId] !== undefined) return;
              const sessions = await tx.doc(SessionsDoc);
              const record = sessions.sessions[task.input.key];
              if (record?.taskId !== taskId || !isActive(record.state)) return;
              const now = runtime.now();
              await admitReport(
                tx,
                main,
                {
                  id: reportId,
                  key: task.input.key,
                  status: "failed",
                  summary: `Settle failed, so the run's answer is missing: ${message}`.slice(
                    0,
                    800,
                  ),
                  createdAt: now,
                  deliveredAt: null,
                },
                now,
              );
            }, context)
            .catch(() => undefined);
          await runtime
            .commit(async (tx) => {
              const sessions = await tx.doc(SessionsDoc);
              const record = sessions.sessions[task.input.key];
              if (record?.taskId !== taskId || !isActive(record.state)) return;
              const lease = await tx.doc(SessionLeaseDoc);
              record.turns += 1;
              record.state = "failed";
              record.continuable = false;
              normalizeSessionPhase(record);
              record.lastError = `Settle failed: ${message}`.slice(0, 400);
              record.lastSummary = record.lastError;
              record.updatedAt = runtime.now();
              releaseLease(lease, record.key);
            }, context)
            .catch(() => undefined);
          throw err;
        }
      },
    },
    abort: async (task, runtime, context) => {
      await runtime.commit(async (tx) => {
        const sessions = await tx.doc(SessionsDoc);
        const record = sessions.sessions[task.input.key];
        if (record?.taskId === String(runtime.taskId)) {
          releaseLease(await tx.doc(SessionLeaseDoc), record.key);
          if (isActive(record.state)) {
            record.state = "done";
            record.continuable = false;
            normalizeSessionPhase(record);
            record.lastSummary = "closed";
            record.lastError = null;
            record.updatedAt = runtime.now();
          }
        }
        return { status: "terminal", outcome: { status: "aborted" } };
      }, context);
    },
  });
}
