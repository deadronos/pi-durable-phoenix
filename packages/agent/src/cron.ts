import type { Context } from "@earendil-works/chord/context";
import {
  defineExtension,
  defineTool,
  type Harness,
  ROOT_CONVERSATION_ID,
  type TaskId,
} from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import {
  CronJobsDoc,
  createPhoenixCronTask,
  validateScheduleExpression,
  type CronExtensionDeps,
  type CronJobRecord,
} from "./cron-task.ts";

export {
  CronJobsDoc,
  HeartbeatDecisionDoc,
  createPhoenixCronTask,
  extractTextFromEntryRecord,
  isWithinQuietHours,
  nextScheduleTimeMs,
  validateScheduleExpression,
} from "./cron-task.ts";
export type { CronExtensionDeps, CronJobRecord } from "./cron-task.ts";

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
