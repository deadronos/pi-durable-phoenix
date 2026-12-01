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
  textOf,
  type PersonaManager,
  type PhoenixConfigStore,
  withOriginMarker,
} from "@pi-phoenix/core";

import { originEntry } from "./control-ui-provenance.ts";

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

const INTERVAL_RE = /^@every\s+(\d+)\s*(s|m|h|d)$/i;

function parseCronField(field: string, min: number, max: number): Set<number> {
  const result = new Set<number>();
  const parts = field.split(",");

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) throw new Error(`Empty cron field segment in "${field}"`);

    const [rangeRaw, stepRaw] = part.split("/");
    if (rangeRaw === undefined) throw new Error(`Invalid cron segment "${part}"`);

    const step = stepRaw !== undefined ? Number.parseInt(stepRaw, 10) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step "${stepRaw}" in "${part}"`);
    }

    let start: number;
    let end: number;
    if (rangeRaw === "*") {
      start = min;
      end = max;
    } else if (rangeRaw.includes("-")) {
      const [aRaw, bRaw] = rangeRaw.split("-");
      start = Number.parseInt(aRaw ?? "", 10);
      end = Number.parseInt(bRaw ?? "", 10);
    } else {
      start = Number.parseInt(rangeRaw, 10);
      end = stepRaw !== undefined ? max : start;
    }

    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < min ||
      end > max ||
      start > end
    ) {
      throw new Error(`Out-of-range cron value "${part}" (expected ${min}-${max})`);
    }

    for (let v = start; v <= end; v += step) {
      result.add(v);
    }
  }

  return result;
}

export function validateScheduleExpression(schedule: string): void {
  const trimmed = schedule.trim();
  if (INTERVAL_RE.test(trimmed)) {
    const match = INTERVAL_RE.exec(trimmed)!;
    const count = Number.parseInt(match[1]!, 10);
    if (count <= 0) throw new Error("Interval must be positive.");
    return;
  }

  const normalized =
    trimmed === "@hourly"
      ? "0 * * * *"
      : trimmed === "@daily" || trimmed === "@midnight"
        ? "0 0 * * *"
        : trimmed === "@weekly"
          ? "0 0 * * 0"
          : trimmed;

  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid schedule "${schedule}". Expected 5-field cron (e.g. "0 9 * * *"), @hourly/@daily/@weekly, or "@every 30m".`,
    );
  }

  parseCronField(fields[0]!, 0, 59);
  parseCronField(fields[1]!, 0, 23);
  parseCronField(fields[2]!, 1, 31);
  parseCronField(fields[3]!, 1, 12);
  parseCronField(fields[4]!, 0, 7);
}

export function nextScheduleTimeMs(schedule: string, fromMs: number): number {
  const trimmed = schedule.trim();
  const intervalMatch = INTERVAL_RE.exec(trimmed);
  if (intervalMatch !== null) {
    const amount = Number.parseInt(intervalMatch[1]!, 10);
    const unit = intervalMatch[2]!.toLowerCase();
    const mult =
      unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    return fromMs + Math.max(1_000, amount * mult);
  }

  const normalized =
    trimmed === "@hourly"
      ? "0 * * * *"
      : trimmed === "@daily" || trimmed === "@midnight"
        ? "0 0 * * *"
        : trimmed === "@weekly"
          ? "0 0 * * 0"
          : trimmed;

  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Invalid cron expression "${schedule}"`);
  }

  const minutes = parseCronField(fields[0]!, 0, 59);
  const hours = parseCronField(fields[1]!, 0, 23);
  const doms = parseCronField(fields[2]!, 1, 31);
  const months = parseCronField(fields[3]!, 1, 12);
  const dowsRaw = parseCronField(fields[4]!, 0, 7);
  const dows = new Set([...dowsRaw].map((d) => (d === 7 ? 0 : d)));

  // Start at the next whole minute strictly after fromMs
  const candidate = new Date(fromMs);
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);

  const maxIterations = 366 * 24 * 60;
  for (let i = 0; i < maxIterations; i++) {
    const m = candidate.getMinutes();
    const h = candidate.getHours();
    const dom = candidate.getDate();
    const month = candidate.getMonth() + 1;
    const dow = candidate.getDay();

    if (minutes.has(m) && hours.has(h) && doms.has(dom) && months.has(month) && dows.has(dow)) {
      return candidate.getTime();
    }
    candidate.setMinutes(candidate.getMinutes() + 1);
  }

  throw new Error(`Could not find next occurrence within 366 days for "${schedule}"`);
}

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
}

export function extractTextFromEntryRecord(
  entry: { model?: readonly unknown[] } | undefined,
): string {
  const message = entry?.model?.[0] as { content?: readonly unknown[] } | undefined;
  return textOf(message);
}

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
          const alreadyNotified = await runtime.memo<boolean>(`notified:${runAt}`, context);
          if (!alreadyNotified) {
            const prefix = job.id === "heartbeat" ? "💓 [Heartbeat]" : `⏰ [${job.name}]`;
            await deps.onProactiveMessage(`${prefix}\n${text}`, `cron:${runtime.taskId}:${runAt}`);
            await runtime.memo(`notified:${runAt}`, true, context);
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
