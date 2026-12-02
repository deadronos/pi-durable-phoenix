import type { Context } from "@earendil-works/chord/context";
import {
  configure,
  type ConversationId,
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  type EntryId,
  type Harness,
  ROOT_CONVERSATION_ID,
  SubmissionSettled,
  type TaskId,
} from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import {
  ConversationRoleDoc,
  nextScheduleTimeMs,
  textOf,
  type PersonaManager,
  type PhoenixConfigStore,
  validateScheduleExpression,
  withOriginMarker,
} from "@pi-phoenix/core";

import { originEntry } from "./control-ui-provenance.ts";

// The schedule grammar lives in core (#117) so the tool, the task and the docs cannot disagree;
// these re-exports keep `../src/cron.ts` the import path the agent tests already use.
export { nextScheduleTimeMs, validateScheduleExpression };

export type CronJobRecord = {
  id: string;
  name: string;
  schedule: string;
  prompt: string;
  enabled: boolean;
  deliverToTelegram: boolean;
  taskId: TaskId | null;
  conversationId: ConversationId | null;
  createdAt: number;
  lastRunAt: number | null;
  lastStatus: "ok" | "error" | "skipped" | null;
  lastSummary: string | null;
};

export const CronJobsDoc = defineDoc<{ jobs: Record<string, CronJobRecord> }>({
  kind: "phoenix.cron_jobs",
  version: 1,
  scope: "session",
  initial: () => ({ jobs: {} }),
  checkpointWhen: () => false,
});

export function isWithinQuietHours(
  nowMs: number,
  quietHours?: { startHour: number; endHour: number },
): boolean {
  if (!quietHours) return false;
  const hour = new Date(nowMs).getHours();
  if (quietHours.startHour === quietHours.endHour) return false;
  if (quietHours.startHour < quietHours.endHour) {
    return hour >= quietHours.startHour && hour < quietHours.endHour;
  }
  // Overnight wrap (e.g. 23 -> 7)
  return hour >= quietHours.startHour || hour < quietHours.endHour;
}

type CronCheckpoint =
  | { phase: "sleep" }
  | { phase: "trigger"; runAt: number }
  | { phase: "afterRun"; runAt: number; key: string; conversationId: ConversationId };

export interface CronExtensionDeps {
  configStore: PhoenixConfigStore;
  personaManager: PersonaManager;
  stagingDir: string;
  readAssistantText: (
    conversationId: ConversationId,
    entryId: EntryId,
    context: Context,
  ) => Promise<string>;
  onProactiveMessage: (text: string, id: string) => Promise<void>;
  heartbeatDecision?: (checklist: string) => Promise<"run" | "skip">;
}

export function extractTextFromEntryRecord(
  entry: { model?: readonly unknown[] } | undefined,
): string {
  const message = entry?.model?.[0] as { content?: readonly unknown[] } | undefined;
  return textOf(message);
}

export const HeartbeatDecisionDoc = defineDoc<{ runAt: number | null; choice: "run" | "skip" }>({
  kind: "phoenix.heartbeat-decision",
  version: 1,
  scope: "task",
  initial: () => ({ runAt: null, choice: "run" }),
  checkpointWhen: () => true,
});

export function createPhoenixCronTask(deps: CronExtensionDeps) {
  return defineTask<{ jobId: string }, CronCheckpoint, null>({
    name: "phoenix.cron",
    version: 1,
    initial: () => ({ phase: "sleep" }),
    phases: {
      sleep: async (task, runtime, context) => {
        const doc = await runtime.snapshot(CronJobsDoc, context);
        const job = doc?.jobs[task.input.jobId];
        if (!job || !job.enabled) {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
            context,
          );
          return;
        }
        const nextRunAt = nextScheduleTimeMs(job.schedule, runtime.now());
        await runtime.sleepUntil(nextRunAt, { phase: "trigger", runAt: nextRunAt }, context);
      },

      trigger: async (task, runtime, context) => {
        const doc = await runtime.snapshot(CronJobsDoc, context);
        const job = doc?.jobs[task.input.jobId];
        if (!job || !job.enabled) {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
            context,
          );
          return;
        }

        const nowMs = runtime.now();
        const runAt = task.state.checkpoint.runAt;
        const behavior = deps.configStore.get();
        let promptToSend = job.prompt;

        if (job.id === "heartbeat") {
          if (isWithinQuietHours(nowMs, behavior.heartbeat?.quietHours)) {
            const nextRunAt = nextScheduleTimeMs(job.schedule, nowMs);
            await runtime.commit(async (tx) => {
              const jobsDoc = await tx.doc(CronJobsDoc);
              const existing = jobsDoc.jobs[job.id];
              if (existing) {
                existing.lastRunAt = nowMs;
                existing.lastStatus = "skipped";
                existing.lastSummary = "Skipped (quiet hours)";
              }
              return {
                status: "sleeping",
                until: nextRunAt,
                checkpoint: { phase: "trigger", runAt: nextRunAt },
              };
            }, context);
            return;
          }

          const checklist = deps.personaManager.readActionableHeartbeat(
            behavior.personas.defaultPersona,
          );
          if (checklist === undefined) {
            const nextRunAt = nextScheduleTimeMs(job.schedule, nowMs);
            await runtime.commit(async (tx) => {
              const jobsDoc = await tx.doc(CronJobsDoc);
              const existing = jobsDoc.jobs[job.id];
              if (existing) {
                existing.lastRunAt = nowMs;
                existing.lastStatus = "skipped";
                existing.lastSummary = "Skipped (no actionable HEARTBEAT.md items)";
              }
              return {
                status: "sleeping",
                until: nextRunAt,
                checkpoint: { phase: "trigger", runAt: nextRunAt },
              };
            }, context);
            return;
          }

          const previous = await runtime.snapshot(HeartbeatDecisionDoc, runtime.taskId, context);
          let choice = previous?.runAt === runAt ? previous.choice : "run";
          if (
            previous?.runAt !== runAt &&
            behavior.decisionModel?.enabled === true &&
            behavior.decisionModel.hooks?.cronGate === true &&
            deps.heartbeatDecision !== undefined
          ) {
            choice = await deps.heartbeatDecision(checklist).catch(() => "run" as const);
            await runtime.commit(async (tx) => {
              const decision = await tx.doc(HeartbeatDecisionDoc, runtime.taskId);
              decision.runAt = runAt;
              decision.choice = choice;
              return undefined;
            }, context);
          }
          if (choice === "skip") {
            const nextRunAt = nextScheduleTimeMs(job.schedule, nowMs);
            await runtime.commit(async (tx) => {
              const existing = (await tx.doc(CronJobsDoc)).jobs[job.id];
              if (existing?.taskId === runtime.taskId) {
                existing.lastRunAt = nowMs;
                existing.lastStatus = "skipped";
                existing.lastSummary = "Skipped (decision model found no required action)";
              }
              return {
                status: "sleeping",
                until: nextRunAt,
                checkpoint: { phase: "trigger", runAt: nextRunAt },
              };
            }, context);
            return;
          }

          promptToSend = [
            "[PROACTIVE HEARTBEAT CHECK]",
            "Review the HEARTBEAT.md checklist below. If nothing needs the user's attention, reply with exactly `HEARTBEAT_OK`.",
            "Otherwise, provide a concise actionable update.",
            "",
            checklist,
          ].join("\n");
        }

        // Ensure dedicated conversation for this cron job exists and uses current model config
        let convId: ConversationId | null = job.conversationId;
        if (convId === null) {
          await runtime.commit(async (tx) => {
            const jobsDoc = await tx.doc(CronJobsDoc);
            const currentJob = jobsDoc.jobs[job.id];
            if (currentJob !== undefined && currentJob.conversationId !== null) {
              convId = currentJob.conversationId;
              return;
            }
            const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
            await configure(tx, created.id, {
              model: { provider: behavior.model.provider, modelId: behavior.model.modelId },
              thinkingLevel: behavior.model.thinkingLevel ?? null,
              cwd: deps.stagingDir,
            });
            const roleDoc = await tx.doc(ConversationRoleDoc, created.id);
            roleDoc.role = "owner";
            roleDoc.userId = 0;
            if (currentJob) {
              currentJob.conversationId = created.id;
            }
            convId = created.id;
          }, context);
        } else {
          // #117: a recurring job used to keep the model/thinking level it was created with, so a
          // hot-reloaded `phoenix.config.json` changed every conversation except the cron ones.
          // Re-applying the current config on each trigger is idempotent (a given field replaces
          // the stored one) and costs one commit per run, not per tick.
          const target = convId;
          await runtime.commit(async (tx) => {
            await configure(tx, target, {
              model: { provider: behavior.model.provider, modelId: behavior.model.modelId },
              thinkingLevel: behavior.model.thinkingLevel ?? null,
            });
          }, context);
        }

        const targetConv = await runtime.conversation(convId!, context);
        if (targetConv === undefined) {
          const nextRunAt = nextScheduleTimeMs(job.schedule, nowMs);
          await runtime.sleepUntil(nextRunAt, { phase: "trigger", runAt: nextRunAt }, context);
          return;
        }

        const key = `run:${runAt}`;
        await runtime.commit(async (tx) => {
          await targetConv.admit(tx, {
            type: "input",
            // #76: a scheduled trigger must not read like something the owner typed.
            content: withOriginMarker(promptToSend, { source: "cron", jobId: String(job.id) }),
            requestId: `cron:${job.id}:${runAt}`,
            entry: originEntry({ source: "cron", jobId: String(job.id) }),
            whenBusy: "followUp",
            notify: { taskId: runtime.taskId, key },
          });
          return {
            status: "sleeping",
            signals: [SubmissionSettled.key(key)],
            checkpoint: { phase: "afterRun", runAt, key, conversationId: convId! },
          };
        }, context);
      },

      afterRun: async (task, runtime, context) => {
        const { runAt, key, conversationId } = task.state.checkpoint;
        const settledState = await runtime.readSignal(SubmissionSettled, key, context);
        const doc = await runtime.snapshot(CronJobsDoc, context);
        const job = doc?.jobs[task.input.jobId];

        let status: "ok" | "error" | "skipped" = "ok";
        let text = "";

        if (settledState?.kind === "value") {
          const settled = settledState.value;
          if (
            settled.status === "done" &&
            settled.type === "input" &&
            settled.answer !== undefined
          ) {
            text = await deps.readAssistantText(conversationId, settled.answer, context);
          } else if (settled.status === "unanswered") {
            status = "error";
            const detail = settled.detail !== undefined ? `: ${String(settled.detail)}` : "";
            text = `Run ended unanswered (${settled.reason}${detail})`;
          }
        }

        if (job && job.id === "heartbeat" && text.includes("HEARTBEAT_OK")) {
          status = "skipped";
        } else if (job && job.deliverToTelegram && text.length > 0) {
          // #117: the dedupe memo used to be keyed by the run timestamp, so a job that ran nightly
          // grew the task's `memos` object by one entry per night, forever (there is no memo-delete
          // API). One key holding the last notified run has the same effect — this task's phases run
          // one at a time, so two runs cannot interleave — and stays O(1).
          const lastNotified = await runtime.memo<number>("notified", context);
          if (lastNotified !== runAt) {
            const prefix = job.id === "heartbeat" ? "💓 [Heartbeat]" : `⏰ [${job.name}]`;
            await deps.onProactiveMessage(`${prefix}\n${text}`, `cron:${runtime.taskId}:${runAt}`);
            await runtime.memo("notified", runAt, context);
          }
        }

        if (!job || !job.enabled) {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
            context,
          );
          return;
        }

        const nowMs = runtime.now();
        const nextRunAt = nextScheduleTimeMs(job.schedule, nowMs);

        await runtime.commit(async (tx) => {
          const jobsDoc = await tx.doc(CronJobsDoc);
          const current = jobsDoc.jobs[job.id];
          if (current) {
            current.lastRunAt = nowMs;
            current.lastStatus = status;
            current.lastSummary = text.slice(0, 300);
          }
          return {
            status: "sleeping",
            until: nextRunAt,
            checkpoint: { phase: "trigger", runAt: nextRunAt },
          };
        }, context);
      },
    },
    abort: (_task, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });
}

export class CronManager {
  private readonly harness: Harness;
  private readonly cronTask: ReturnType<typeof createPhoenixCronTask>;

  constructor(harness: Harness, cronTask: ReturnType<typeof createPhoenixCronTask>) {
    this.harness = harness;
    this.cronTask = cronTask;
  }

  async listJobs(context: Context): Promise<CronJobRecord[]> {
    const doc = await this.harness.snapshot(CronJobsDoc, context);
    return Object.values(doc?.jobs ?? {});
  }

  async addJob(
    input: {
      id?: string;
      name: string;
      schedule: string;
      prompt: string;
      deliverToTelegram?: boolean;
    },
    context: Context,
  ): Promise<CronJobRecord> {
    validateScheduleExpression(input.schedule);
    const id =
      input.id?.trim() ||
      `${input.name
        .trim()
        .toLowerCase()
        .replaceAll(/[^a-z0-9_-]/g, "-")}-${Date.now().toString(36)}`;

    let oldTaskId: TaskId | null = null;
    const record = await this.harness.commit(async (tx) => {
      const jobsDoc = await tx.doc(CronJobsDoc);
      oldTaskId = jobsDoc.jobs[id]?.taskId ?? null;

      const taskId = await tx.createTask(
        this.cronTask,
        { jobId: id },
        {
          conversationId: ROOT_CONVERSATION_ID,
          ownership: { kind: "conversation" },
          background: true,
        },
      );

      const next: CronJobRecord = {
        id,
        name: input.name.trim(),
        schedule: input.schedule.trim(),
        prompt: input.prompt,
        enabled: true,
        deliverToTelegram: input.deliverToTelegram ?? true,
        conversationId: jobsDoc.jobs[id]?.conversationId ?? null,
        createdAt: jobsDoc.jobs[id]?.createdAt ?? Date.now(),
        taskId,
        lastRunAt: jobsDoc.jobs[id]?.lastRunAt ?? null,
        lastStatus: jobsDoc.jobs[id]?.lastStatus ?? null,
        lastSummary: jobsDoc.jobs[id]?.lastSummary ?? null,
      };
      jobsDoc.jobs[id] = next;
      return next;
    }, context);

    if (oldTaskId !== null) {
      await this.harness.abortTask(oldTaskId, context).catch(() => undefined);
    }
    return record;
  }

  async removeJob(id: string, context: Context): Promise<boolean> {
    let taskIdToAbort: TaskId | null = null;
    const removed = await this.harness.commit(async (tx) => {
      const jobsDoc = await tx.doc(CronJobsDoc);
      const existing = jobsDoc.jobs[id];
      if (!existing) return false;
      taskIdToAbort = existing.taskId;
      delete jobsDoc.jobs[id];
      return true;
    }, context);

    if (taskIdToAbort !== null) {
      await this.harness.abortTask(taskIdToAbort, context).catch(() => undefined);
    }
    return removed;
  }

  async syncHeartbeatJob(
    heartbeatConfig:
      | { enabled: boolean; intervalMs: number; deliverToTelegram: boolean }
      | undefined,
    context: Context,
  ): Promise<void> {
    const jobsDoc = await this.harness.snapshot(CronJobsDoc, context);
    const existing = jobsDoc?.jobs.heartbeat;

    if (!heartbeatConfig?.enabled) {
      if (existing !== undefined) {
        await this.removeJob("heartbeat", context);
      }
      return;
    }

    const seconds = Math.max(5, Math.round(heartbeatConfig.intervalMs / 1_000));
    const schedule = seconds % 60 === 0 ? `@every ${seconds / 60}m` : `@every ${seconds}s`;

    if (
      existing !== undefined &&
      existing.enabled &&
      existing.schedule === schedule &&
      existing.deliverToTelegram === heartbeatConfig.deliverToTelegram
    ) {
      return;
    }

    await this.addJob(
      {
        id: "heartbeat",
        name: "Proactive Heartbeat",
        schedule,
        prompt: "Check HEARTBEAT.md",
        deliverToTelegram: heartbeatConfig.deliverToTelegram,
      },
      context,
    );
  }
}

export function createCronExtension(deps: CronExtensionDeps, getCronManager: () => CronManager) {
  const cronTask = createPhoenixCronTask(deps);

  const cronAdd = defineTool({
    name: "cron_add",
    description:
      'Schedule a durable recurring cron job (5-field cron like "0 9 * * *", "@hourly", "@daily", or "@every 30m"). Survives restarts and Blue/Green swaps.',
    parameters: obj({
      name: str({ description: "Short human-readable name for the job." }),
      schedule: str({
        description: 'Cron expression ("0 9 * * *"), shortcut ("@daily"), or "@every 30m".',
      }),
      prompt: str({ description: "Prompt to execute on each scheduled run." }),
      deliverToTelegram: opt(
        bool({ description: "Forward the job result to Telegram (default true)." }),
      ),
    }),
    execute: async (args, _api, context) => {
      const job = await getCronManager().addJob(args, context);
      return {
        output: [
          {
            type: "text",
            text: `Scheduled cron job "${job.name}" (id=${job.id}, schedule="${job.schedule}", taskId=${job.taskId}).`,
          },
        ],
      };
    },
  });

  const cronList = defineTool({
    name: "cron_list",
    description: "List all active durable cron jobs and their last run status.",
    parameters: obj({}),
    replay: "safe",
    execute: async (_args, _api, context) => {
      const jobs = await getCronManager().listJobs(context);
      return {
        output: [{ type: "text", text: JSON.stringify(jobs, null, 2) }],
      };
    },
  });

  const cronRemove = defineTool({
    name: "cron_remove",
    description: "Remove a durable cron job by ID and abort its scheduled task.",
    parameters: obj({
      id: str({ description: "Cron job ID to remove." }),
    }),
    execute: async (args, _api, context) => {
      const removed = await getCronManager().removeJob(args.id, context);
      return {
        output: [
          {
            type: "text",
            text: removed ? `Removed cron job "${args.id}".` : `Cron job "${args.id}" not found.`,
          },
        ],
        isError: !removed,
      };
    },
  });

  return {
    cronTask,
    extension: defineExtension({
      name: "phoenix-cron",
      tasks: [cronTask],
      tools: [cronAdd, cronList, cronRemove],
    }),
  };
}
