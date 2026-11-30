import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  type ConversationId,
  defineTask,
  type EntryId,
  type Harness,
  type Registry,
  SubmissionSettled,
  type ToolRegistration,
  UsageDoc,
} from "@earendil-works/pi-durable";
import {
  type SubagentReport,
  SubagentReportsDoc,
  ConversationPersonaDoc,
  ConversationRoleDoc,
  MAIN_SESSION_KEY,
  nextSessionKey,
  parseSessionKey,
  SESSION_AGENT,
  type SessionModelRef,
  type SessionRecord,
  SessionsDoc,
  slugifySessionName,
} from "@pi-phoenix/core";

/** Tools a subagent must never hold: only `main` may deploy or restart the container. */
export const SUBAGENT_FORBIDDEN_TOOLS = [
  "phoenix_request_swap",
  "phoenix_request_rebuild",
] as const;

export interface SessionManagerOptions {
  harness: Harness;
  registry: Registry;
  /** Durable task that runs a spawned session (see `createSubagentTask`). */
  subagentTask: ReturnType<typeof createSubagentTask>;
  maxConcurrent?: number;
  defaultPersona: string;
  ownerUserId: number;
  defaultModel: SessionModelRef | null;
  /** cwd handed to subagent conversations (normally the staging slot). */
  stagingDir: string;
}

export interface SpawnSessionInput {
  task: string;
  title?: string;
  slug?: string;
  persona?: string;
  model?: SessionModelRef | null;
  budgetTokens?: number;
  usdBudget?: number;
  maxTurns?: number;
}

export interface SessionActionResult {
  ok: boolean;
  error?: string;
}

function forbiddenToolRegistrations(registry: Registry): ToolRegistration[] {
  const forbidden = new Set<string>(SUBAGENT_FORBIDDEN_TOOLS);
  return registry
    .snapshot()
    .tools()
    .filter((entry) => forbidden.has(entry.tool.name))
    .map((entry) => entry.tool);
}

export interface SubagentTaskDeps {
  /** Reads the assistant text of a settled submission. */
  readAssistantText(
    conversationId: ConversationId,
    entryId: EntryId,
    context: Context,
  ): Promise<string>;
  /** Hand a finished run to the main session (batched by the caller). */
  onReport(report: SubagentReport): Promise<void>;
  defaultBudgetTokens: number | null;
  defaultUsdBudget: number | null;
}

type SubagentCheckpoint = { phase: "run" } | { phase: "afterRun"; key: string };

function usageTotals(
  usage:
    | {
        models?: Record<string, { totalTokens?: number; cost?: { total?: number } }>;
        tools?: Record<string, { totalTokens?: number; cost?: { total?: number } }>;
      }
    | undefined,
): { tokens: number; costUsd: number; costKnown: boolean } {
  let tokens = 0;
  let costUsd = 0;
  for (const bucket of [usage?.models ?? {}, usage?.tools ?? {}]) {
    for (const entry of Object.values(bucket)) {
      tokens += entry.totalTokens ?? 0;
      costUsd += entry.cost?.total ?? 0;
    }
  }
  // A provider that reports tokens but no pricing leaves cost at 0: treat that as unknown.
  const costKnown = !(tokens > 0 && costUsd === 0);
  return { tokens, costUsd, costKnown };
}

/**
 * Durable subagent run: one task per spawned session. The task submits the task text
 * to the session's conversation, waits for the submission to settle, then records
 * usage, budgets the next turn and queues a report. Survives swaps and rebuilds.
 */
export function createSubagentTask(deps: SubagentTaskDeps) {
  return defineTask<{ key: string }, SubagentCheckpoint, null>({
    name: "phoenix.subagent",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        const sessions = await runtime.snapshot(SessionsDoc, context);
        const record = sessions?.sessions[task.input.key];
        if (record === undefined) {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
            context,
          );
          return;
        }
        if (record.state === "done" || record.state === "failed") {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
            context,
          );
          return;
        }

        const tokenBudget = record.budgetTokens ?? deps.defaultBudgetTokens;
        const usdBudget = record.usdBudget ?? deps.defaultUsdBudget;
        const overTokens = tokenBudget !== null && record.usedTokens >= tokenBudget;
        const overUsd = usdBudget !== null && record.costKnown && record.costUsd >= usdBudget;
        const overTurns = record.maxTurns !== null && record.turns >= record.maxTurns;

        if (overTokens || overUsd || overTurns) {
          const reason = overTokens
            ? `token budget exhausted (${String(record.usedTokens)}/${String(tokenBudget)})`
            : overUsd
              ? `USD budget exhausted ($${record.costUsd.toFixed(4)}/$${String(usdBudget)})`
              : `turn limit reached (${String(record.turns)}/${String(record.maxTurns)})`;
          const report: SubagentReport = {
            id: `${record.key}:${String(record.turns)}`,
            key: record.key,
            status: "failed",
            summary: `Stopped: ${reason}`,
            createdAt: runtime.now(),
            deliveredAt: null,
          };
          await runtime.commit(async (tx) => {
            const doc = await tx.doc(SessionsDoc);
            const current = doc.sessions[record.key];
            if (current !== undefined) {
              current.state = "failed";
              current.lastError = reason;
              current.updatedAt = runtime.now();
            }
            const reports = await tx.doc(SubagentReportsDoc);
            reports.reports[report.id] = report;
          }, context);
          await deps.onReport(report);
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
            context,
          );
          return;
        }

        const conversation = await runtime.conversation(record.conversationId, context);
        if (conversation === undefined) {
          await runtime.commit(async (tx) => {
            const doc = await tx.doc(SessionsDoc);
            const current = doc.sessions[record.key];
            if (current !== undefined) {
              current.state = "failed";
              current.lastError = "conversation missing";
              current.updatedAt = runtime.now();
            }
          }, context);
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
            context,
          );
          return;
        }

        const runKey = `run:${String(record.turns)}`;
        await conversation.submit(
          {
            type: "input",
            content: record.task,
            requestId: `subagent:${record.key}:${String(record.turns)}`,
            whenBusy: "followUp",
            notify: { taskId: runtime.taskId, key: runKey },
          },
          context,
        );
        await runtime.commit(
          () => ({
            status: "sleeping",
            signals: [SubmissionSettled.key(runKey)],
            checkpoint: { phase: "afterRun", key: runKey },
          }),
          context,
        );
      },

      afterRun: async (task, runtime, context) => {
        const sessions = await runtime.snapshot(SessionsDoc, context);
        const record = sessions?.sessions[task.input.key];
        if (record === undefined) {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
            context,
          );
          return;
        }

        const settledState = await runtime.readSignal(
          SubmissionSettled,
          task.state.checkpoint.key,
          context,
        );
        let summary = "";
        let failed = false;
        if (settledState?.kind === "value") {
          const settled = settledState.value;
          if (
            settled.status === "done" &&
            settled.type === "input" &&
            settled.answer !== undefined
          ) {
            summary = await deps.readAssistantText(record.conversationId, settled.answer, context);
          } else if (settled.status === "unanswered") {
            failed = true;
            summary = `Run ended unanswered (${settled.reason})`;
          }
        } else {
          failed = true;
          summary = "Run did not settle before the task resumed";
        }

        const usageState = await runtime.snapshot(UsageDoc, record.conversationId, context);
        const totals = usageTotals(usageState as Parameters<typeof usageTotals>[0]);
        const turns = record.turns + 1;
        const report: SubagentReport = {
          id: `${record.key}:${String(turns)}`,
          key: record.key,
          status: failed ? "failed" : "done",
          summary: (summary === "" ? "(no output)" : summary).slice(0, 800),
          createdAt: runtime.now(),
          deliveredAt: null,
        };

        await runtime.commit(async (tx) => {
          const doc = await tx.doc(SessionsDoc);
          const current = doc.sessions[record.key];
          if (current !== undefined) {
            current.state = failed ? "failed" : "done";
            current.turns = turns;
            current.usedTokens = totals.tokens;
            current.costUsd = totals.costUsd;
            current.costKnown = totals.costKnown;
            current.lastSummary = report.summary;
            current.lastError = failed ? report.summary : null;
            current.updatedAt = runtime.now();
          }
          const reports = await tx.doc(SubagentReportsDoc);
          reports.reports[report.id] = report;
        }, context);

        await deps.onReport(report);
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
          context,
        );
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
}

/**
 * Sessions are conversations plus a row in `SessionsDoc` — see `docs/agents/sessions.md`.
 * P1 keeps this minimal: create/list/steer/close. Budgets, durable task execution,
 * warm pool, write lease and retention are tracked in the milestone's later issues.
 */
export class SessionManager {
  private readonly harness: Harness;
  private readonly registry: Registry;
  private readonly defaultPersona: string;
  private readonly ownerUserId: number;
  private readonly defaultModel: SessionModelRef | null;
  private readonly stagingDir: string;
  private readonly subagentTask: ReturnType<typeof createSubagentTask>;
  private readonly maxConcurrent: number;

  constructor(options: SessionManagerOptions) {
    this.harness = options.harness;
    this.registry = options.registry;
    this.defaultPersona = options.defaultPersona;
    this.ownerUserId = options.ownerUserId;
    this.defaultModel = options.defaultModel;
    this.stagingDir = options.stagingDir;
    this.subagentTask = options.subagentTask;
    this.maxConcurrent = options.maxConcurrent ?? 3;
  }

  private async readAll(): Promise<Record<string, SessionRecord>> {
    const doc = await this.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);
    return doc?.sessions ?? {};
  }

  async list(): Promise<SessionRecord[]> {
    const sessions = await this.readAll();
    return Object.values(sessions).toSorted((a, b) => b.updatedAt - a.updatedAt);
  }

  async get(key: string): Promise<SessionRecord | undefined> {
    const sessions = await this.readAll();
    return sessions[key];
  }

  /** Record the root conversation as `agent:main:main` if it is not in the store yet. */
  async ensureMain(conversationId: ConversationId): Promise<SessionRecord> {
    const existing = await this.get(MAIN_SESSION_KEY);
    if (existing !== undefined) return existing;
    const now = Date.now();
    const record: SessionRecord = {
      key: MAIN_SESSION_KEY,
      conversationId,
      parentKey: null,
      kind: "main",
      state: "idle",
      title: "main",
      task: "main session",
      persona: this.defaultPersona,
      model: this.defaultModel,
      createdAt: now,
      updatedAt: now,
      lastSummary: null,
      lastError: null,
      taskId: null,
      budgetTokens: null,
      usdBudget: null,
      maxTurns: null,
      usedTokens: 0,
      costUsd: 0,
      costKnown: true,
      turns: 0,
    };
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      doc.sessions[MAIN_SESSION_KEY] = record;
    }, BACKGROUND_CONTEXT);
    return record;
  }

  async spawn(input: SpawnSessionInput): Promise<SessionRecord> {
    const task = input.task.trim();
    if (task === "") throw new Error("A subagent task description is required.");

    const sessions = await this.readAll();
    const active = Object.values(sessions).filter(
      (session) =>
        session.kind !== "main" && (session.state === "running" || session.state === "waiting"),
    );
    if (active.length >= this.maxConcurrent) {
      throw new Error(
        `Concurrency cap reached (${String(active.length)}/${String(this.maxConcurrent)} subagents active). Close one with subagent_close first.`,
      );
    }
    const slug = input.slug?.trim() || slugifySessionName(input.title ?? task);
    const key = nextSessionKey(sessions, SESSION_AGENT, slug);
    const persona = input.persona?.trim() || this.defaultPersona;
    const model = input.model === undefined ? this.defaultModel : input.model;
    const now = Date.now();

    const removedTools = forbiddenToolRegistrations(this.registry);
    const conversation = await this.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          cwd: this.stagingDir,
          ...(model === null ? {} : { model }),
          ...(removedTools.length === 0 ? {} : { tools: { remove: removedTools } }),
        },
        init: async (tx, conversationId) => {
          const roleDoc = await tx.doc(ConversationRoleDoc, conversationId);
          roleDoc.role = "owner";
          roleDoc.userId = this.ownerUserId;
          const personaDoc = await tx.doc(ConversationPersonaDoc, conversationId);
          personaDoc.name = persona;
        },
      },
      BACKGROUND_CONTEXT,
    );

    const record: SessionRecord = {
      key,
      conversationId: conversation.id,
      parentKey: MAIN_SESSION_KEY,
      kind: "task",
      state: "running",
      title: input.title?.trim() || task.slice(0, 80),
      task,
      persona,
      model,
      createdAt: now,
      updatedAt: now,
      lastSummary: null,
      lastError: null,
      taskId: null,
      budgetTokens: input.budgetTokens ?? null,
      usdBudget: input.usdBudget ?? null,
      maxTurns: input.maxTurns ?? null,
      usedTokens: 0,
      costUsd: 0,
      costKnown: true,
      turns: 0,
    };

    const recordWithTask = await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      const taskId = await tx.createTask(
        this.subagentTask,
        { key },
        { conversationId: conversation.id, ownership: { kind: "conversation" }, background: true },
      );
      const stored: SessionRecord = { ...record, taskId: String(taskId) };
      doc.sessions[key] = stored;
      return stored;
    }, BACKGROUND_CONTEXT);

    return recordWithTask;
  }

  private async conversationFor(key: string): Promise<Conversation | undefined> {
    const record = await this.get(key);
    if (record === undefined) return undefined;
    return this.harness.conversation(record.conversationId, BACKGROUND_CONTEXT);
  }

  private async updateState(
    key: string,
    patch: Partial<Pick<SessionRecord, "state" | "lastSummary" | "lastError">>,
  ): Promise<void> {
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      const record = doc.sessions[key];
      if (record === undefined) return;
      Object.assign(record, patch, { updatedAt: Date.now() });
    }, BACKGROUND_CONTEXT);
  }

  async steer(key: string, message: string): Promise<SessionActionResult> {
    if (parseSessionKey(key) === undefined) {
      return {
        ok: false,
        error: `Invalid session key "${key}". Expected agent:<agent>:<session>.`,
      };
    }
    if (key === MAIN_SESSION_KEY) {
      return { ok: false, error: "Steering the main session is what a normal turn already does." };
    }
    const conversation = await this.conversationFor(key);
    if (conversation === undefined) return { ok: false, error: `Unknown session "${key}".` };
    try {
      await conversation.submit(
        {
          type: "input",
          content: message.trim(),
          requestId: `steer:${key}:${String(Date.now())}`,
          whenBusy: "steer",
        },
        BACKGROUND_CONTEXT,
      );
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    await this.updateState(key, { state: "running" });
    return { ok: true };
  }

  async close(key: string, options: { reason?: string } = {}): Promise<SessionActionResult> {
    if (key === MAIN_SESSION_KEY) {
      return { ok: false, error: "The main session cannot be closed." };
    }
    const conversation = await this.conversationFor(key);
    if (conversation === undefined) return { ok: false, error: `Unknown session "${key}".` };
    await conversation.abort(BACKGROUND_CONTEXT).catch(() => undefined);
    await this.updateState(key, {
      state: "done",
      lastSummary: options.reason?.trim() || "closed",
    });
    return { ok: true };
  }
}
