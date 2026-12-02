import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  configure,
  type Conversation,
  type ConversationHandle,
  type ConversationId,
  defineTask,
  type EntryId,
  type Harness,
  LiveDoc,
  type Registry,
  ROOT_CONVERSATION_ID,
  type SubmissionDraft,
  SubmissionSettled,
  type TaskId,
  type ToolRegistration,
  type Tx,
  UsageDoc,
} from "@earendil-works/pi-durable";
import {
  appendAuditEvent,
  capReplyWait,
  checkMessageGate,
  estimateMessageTokens,
  hopCountFor,
  inboxMessages,
  markUntrusted,
  MAX_MESSAGE_HOPS,
  MESSAGE_WINDOW_MS,
  neutralizeOriginMarkers,
  resolveMessageTarget,
  sentSince,
  taskMayResume,
  type SessionMessage,
  SessionMessagesDoc,
  DEFAULT_SESSION_RETENTION,
  decideLease,
  decideSupervisorAction,
  formatIdleDuration,
  nudgeText,
  resolveSessionSupervisorConfig,
  type DurableTaskStatus,
  type SessionSupervisorConfig,
  type SessionSupervisorConfigInput,
  normalizeSessionPhase,
  normalizeSessionPhases,
  planSessionPrune,
  sessionActivityAt,
  sessionInFlightTools,
  sessionIsContinuable,
  type SessionPrunePlan,
  type SessionLease,
  SessionLeaseDoc,
  type SubagentReport,
  SubagentReportsDoc,
  ConversationPersonaDoc,
  ConversationRoleDoc,
  formatSessionKey,
  MAIN_SESSION_KEY,
  nextSessionKey,
  parseSessionKey,
  SESSION_AGENT,
  type SessionModelRef,
  type SessionRecord,
  type SessionRetentionConfig,
  SessionsDoc,
  slugifySessionName,
  WORKER_SESSION_KEY,
  withOriginMarker,
  type MessageOrigin,
} from "@pi-phoenix/core";

import { controlUiInputEntry, originEntry } from "./control-ui-provenance.ts";

/** Tools a subagent must never hold: only `main` may deploy or restart the container. */
export const SUBAGENT_FORBIDDEN_TOOLS = [
  "phoenix_request_swap",
  "phoenix_request_rebuild",
] as const;

/**
 * Tools a `readOnly` worker loses on top of those (#114 review P2-5).
 *
 * `readOnly` was a promise in the session row — "this task does not write the staging slot" — that
 * nothing enforced: the worker skipped the write lease but kept `write` and `edit`, so two "parallel
 * reviews" could still race on the same file with no lease between them. The conversation is created
 * with those tools removed, so the promise is a capability.
 *
 * `bash` stays: a reviewer needs `git`, `pnpm test` and `rg`, and a shell cannot be reduced to a
 * read-only subset. That sentence is the honest one — `bash` can still write, which is why
 * `readOnly` narrows the *lease* claim and never was, and never becomes, a security boundary.
 */
export const READ_ONLY_FORBIDDEN_TOOLS = ["write", "edit"] as const;

export interface SessionManagerOptions {
  harness: Harness;
  registry: Registry;
  /** Durable task that runs a spawned session (see `createSubagentTask`). */
  subagentTask: ReturnType<typeof createSubagentTask>;
  maxConcurrent?: number;
  /** Reads `sessions.retention` from the hot-reloaded config. */
  retention?: () => SessionRetentionConfig;
  /** Absolute token threshold above which an idle worker is compacted (default 20 000). */
  compactionThresholdTokens?: number;
  defaultPersona: string;
  ownerUserId: number;
  defaultModel: SessionModelRef | null;
  /** cwd handed to subagent conversations (normally the staging slot). */
  stagingDir: string;
  /** Injectable clock (tests use a fake one); defaults to `Date.now`. */
  now?: () => number;
  /** Reads `sessions.supervisor` from the hot-reloaded config (#126). */
  supervisor?: () => SessionSupervisorConfigInput | undefined;
  /**
   * Runtime budget defaults, the same ones the durable task's `run` phase falls back to. Needed here
   * so `continueSession` refuses a resume for exactly the reason the run would refuse to start (#141).
   */
  defaultBudgetTokens?: number | null;
  defaultUsdBudget?: number | null;
  /** Append nudge/reclaim events here (defaults to the deploy history next to the data dir). */
  auditPath?: string;
}

/** A browser-owned chat: its own conversation, but no durable task and no submission. */
export interface ChatSessionInput {
  title?: string;
  persona?: string;
  model?: SessionModelRef | null;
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
  /**
   * The task does not write to the staging slot, so this session skips the global write lease and can
   * run alongside other read-only sessions (#101). Reviews, research and lookups qualify; anything
   * that edits files or requests a swap does not.
   */
  readOnly?: boolean;
}

/** `chat-<slug>`, then `chat-<slug>-2`, … within the persisted key pattern. */
function nextChatKey(sessions: Record<string, SessionRecord>, title: string): string {
  const base = formatSessionKey(SESSION_AGENT, `chat-${slugifySessionName(title, "chat")}`);
  if (sessions[base] === undefined) return base;
  for (let seq = 2; seq < 1_000; seq += 1) {
    const candidate = `${base}-${String(seq)}`;
    if (sessions[candidate] === undefined) return candidate;
  }
  return `${base}-${String(Date.now())}`;
}

/**
 * Where an inter-session operation commits and reads.
 *
 * A tool cannot use `harness.commit`: it runs inside its own call's task, so it passes
 * `api.commit`/`api.snapshot` instead (the same rule that keeps task phases on `runtime.commit`).
 * `SessionManager` defaults to the harness, which is what the boot/timer paths want.
 */
export type SessionIo = {
  commit: <T>(change: (tx: Tx) => T | Promise<T>) => Promise<T>;
  snapshotSessions: () => Promise<Record<string, SessionRecord>>;
  snapshotMessages: () => Promise<
    { messages: Record<string, SessionMessage>; nextSeq: number } | undefined
  >;
};

export type SessionSendResult =
  | { ok: true; id: string; to: string; hops: number; reply: string | null }
  | { ok: false; error: string };

export interface SessionActionResult {
  ok: boolean;
  error?: string;
}

/** `subagent_continue` (#141): a resumed row, or the reason a resume is refused. */
export type SessionContinueResult =
  | { ok: true; record: SessionRecord }
  | { ok: false; error: string };

function toolRegistrations(registry: Registry, names: readonly string[]): ToolRegistration[] {
  const wanted = new Set<string>(names);
  return registry
    .snapshot()
    .tools()
    .filter((entry) => wanted.has(entry.tool.name))
    .map((entry) => entry.tool);
}

export interface SubagentTaskDeps {
  /** Reads the assistant text of a settled submission. */
  readAssistantText(
    conversationId: ConversationId,
    entryId: EntryId,
    context: Context,
  ): Promise<string>;
  defaultBudgetTokens: number | null;
  defaultUsdBudget: number | null;
  /** Called after a run settles (compaction/bookkeeping). */
  afterSettled?: (key: string) => Promise<void>;
}

type SubagentCheckpoint = { phase: "run" } | { phase: "afterRun"; key: string };

export function usageTotals(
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

/** The hard limits a session is measured against: the row's own, else the runtime defaults. */
export interface SessionBudgetLimits {
  tokens: number | null;
  usd: number | null;
}

export function sessionBudgetLimits(
  record: Pick<SessionRecord, "budgetTokens" | "usdBudget">,
  defaults: SessionBudgetLimits,
): SessionBudgetLimits {
  return {
    tokens: record.budgetTokens ?? defaults.tokens,
    usd: record.usdBudget ?? defaults.usd,
  };
}

/**
 * Why no further run may start for this row, or `null` (#141).
 *
 * One rule for the durable task's `run` phase and for `continueSession`: the tool must refuse a
 * resume for the same reason the run would refuse to start, or the owner gets "resumed" followed by
 * "budget exhausted" and a second failure. Round caps are deliberately *not* part of this: they pause
 * a run (see `continuable`), they do not end a session.
 */
export function budgetStopReason(
  record: Pick<
    SessionRecord,
    "usedTokens" | "costUsd" | "costKnown" | "budgetTokens" | "usdBudget"
  >,
  defaults: SessionBudgetLimits,
): string | null {
  const limits = sessionBudgetLimits(record, defaults);
  if (limits.tokens !== null && record.usedTokens >= limits.tokens) {
    return `token budget exhausted (${String(record.usedTokens)}/${String(limits.tokens)})`;
  }
  if (limits.usd !== null && record.costKnown && record.costUsd >= limits.usd) {
    return `USD budget exhausted ($${record.costUsd.toFixed(4)}/$${String(limits.usd)})`;
  }
  return null;
}

const LEASE_TTL_MS = 120_000;
const LEASE_RECHECK_MS = 15_000;
const COMPLETED = { status: "terminal", outcome: { status: "completed", result: null } } as const;

function isActive(state: SessionRecord["state"]): boolean {
  return state === "running" || state === "waiting";
}

function releaseLease(lease: { lease: SessionLease }, key: string): void {
  if (lease.lease.holder === key) {
    lease.lease = { holder: null, acquiredAt: 0, expiresAt: 0, renewedAt: 0 };
  }
}

function reportSubmission(report: SubagentReport): SubmissionDraft {
  // Turn-limit reports keep their legacy stored status. Restart interruptions have their own status.
  const icon = report.continuable === true ? "⏸️" : report.status === "done" ? "🤖" : "⚠️";
  let verdict: string = report.status;
  if (report.continuable === true) {
    verdict = report.status === "interrupted" ? "interrupted (resumable)" : "paused (resumable)";
  }
  const origin: MessageOrigin = { source: "subagent", sessionKey: report.key };
  return {
    type: "input",
    // #76: the model must be able to tell a machine report from an owner turn.
    content: withOriginMarker(
      `${icon} Subagent ${report.key} ${verdict}:\n${report.summary}`,
      origin,
    ),
    requestId: `report:${report.id}`,
    entry: originEntry(origin),
    whenBusy: "followUp",
  };
}

async function admitReport(
  tx: Tx,
  main: Pick<ConversationHandle, "admit"> | undefined,
  report: SubagentReport,
  now: number,
): Promise<void> {
  if (main !== undefined) {
    await main.admit(tx, reportSubmission(report));
    report.deliveredAt = now;
  }
  const reports = await tx.doc(SubagentReportsDoc);
  reports.reports[report.id] = report;
}

async function leaseHeldByOther(
  tx: Tx,
  lease: SessionLease,
  sessions: Record<string, SessionRecord>,
  key: string,
  now: number,
): Promise<boolean> {
  if (!decideLease(lease, key, now).ok) return true;
  if (lease.holder === null || lease.holder === key) return false;

  // A running task keeps the lease even if it takes longer than the stale-lease timeout.
  const owner = sessions[lease.holder];
  if (owner?.taskId == null) return false;
  const task = await tx.task(Number(owner.taskId) as TaskId);
  return task !== undefined && task.state.status !== "terminal";
}

/**
 * The durable task's input. `resume` marks a `subagent_continue` run (#141): it admits a `continue`
 * instead of the task text, so the new run starts on the boundary the capped run left behind.
 * Optional, so tasks stored by a runtime that never wrote it still load.
 */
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
              content: record.task,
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
          // A steer admitted just before the run ended can start a follow-up in the same worker.
          // Include that ordinary work in the staging lease lifetime as well.
          const worker = await runtime.conversation(runtime.conversationId, context);
          await worker?.waitForIdle(context);
          const current = (await runtime.snapshot(SessionsDoc, context))?.sessions[task.input.key];
          const conversationId = current?.conversationId ?? runtime.conversationId;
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
          const taskId = String(runtime.taskId);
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
              summary: (restartNotice + (summary === "" ? "(no output)" : summary)).slice(0, 800),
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
              if (record === undefined) return;
              const lease = await tx.doc(SessionLeaseDoc);
              record.turns += 1;
              record.state = "failed";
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
  private readonly retention: () => SessionRetentionConfig;
  private readonly compactionThresholdTokens: number;
  private readonly clock: () => number;
  private readonly supervisorConfig: () => SessionSupervisorConfigInput | undefined;
  private readonly budgetDefaults: SessionBudgetLimits;
  private readonly auditPath: string | undefined;
  /** `(holder, expiresAt)` pairs already reported; one alarm per stale lease, not one per tick. */
  private readonly raisedAlarms = new Set<string>();

  constructor(options: SessionManagerOptions) {
    this.harness = options.harness;
    this.registry = options.registry;
    this.defaultPersona = options.defaultPersona;
    this.ownerUserId = options.ownerUserId;
    this.defaultModel = options.defaultModel;
    this.stagingDir = options.stagingDir;
    this.subagentTask = options.subagentTask;
    this.maxConcurrent = options.maxConcurrent ?? 3;
    this.retention = options.retention ?? (() => DEFAULT_SESSION_RETENTION);
    this.compactionThresholdTokens = options.compactionThresholdTokens ?? 20_000;
    this.clock = options.now ?? (() => Date.now());
    this.supervisorConfig = options.supervisor ?? (() => undefined);
    this.budgetDefaults = {
      tokens: options.defaultBudgetTokens ?? null,
      usd: options.defaultUsdBudget ?? null,
    };
    this.auditPath = options.auditPath;
  }

  /** Current supervisor policy, defaults filled in — hot-reloaded on every tick. */
  supervisorSettings(): SessionSupervisorConfig {
    return resolveSessionSupervisorConfig(this.supervisorConfig());
  }

  /**
   * Record activity for the session that owns `conversationId` (#126), and renew its write lease.
   *
   * `delta` moves the in-flight tool counter: `1` when a tool starts, `-1` when it finishes (the
   * `afterTool` hook runs for error results too). A `delta` of `0` only stamps liveness — that is
   * what a model message does.
   *
   * Why this exists: `state` and `updatedAt` only move on lifecycle transitions, so a run that never
   * settles is frozen at `running` and looks exactly like healthy long work. Why the lease renews
   * here: `LEASE_TTL_MS` used to be written once at run start with no renewal, so any run longer than
   * two minutes silently lost the staging write lease while it was still writing (#126 finding c).
   */
  async noteActivity(
    conversationId: ConversationId,
    delta: 0 | 1 | -1 = 0,
    uncertainTool?: string,
  ): Promise<void> {
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      const record = Object.values(doc.sessions).find(
        (row) => row.conversationId === conversationId,
      );
      if (record === undefined) return;
      const now = this.clock();
      record.lastActivityAt = now;
      const recovery = record.restartRecovery;
      if (
        uncertainTool !== undefined &&
        recovery !== undefined &&
        recovery.taskId === record.taskId
      ) {
        if (!recovery.uncertainTools.includes(uncertainTool))
          recovery.uncertainTools.push(uncertainTool);
      }
      if (delta !== 0) {
        record.inFlightTools = Math.max(0, (record.inFlightTools ?? 0) + delta);
        // Real work resets the nudge count, so "nudged twice" is a statement about *this* idle
        // stretch rather than about the session's whole life (#126 review P1-2). Deliberately only
        // on tool activity: a model message is not progress — the nudge itself wakes the session and
        // produces one, so resetting on messages would nudge forever without ever reclaiming.
        record.nudges = 0;
        record.lastNudgedAt = null;
      }
      const lease = await tx.doc(SessionLeaseDoc);
      if (lease.lease.holder === record.key) {
        lease.lease.renewedAt = now;
        lease.lease.expiresAt = now + LEASE_TTL_MS;
      }
    }, BACKGROUND_CONTEXT);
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

  /** Reconcile reports from runtimes that sent them after the settlement commit. */
  async recoverReports(): Promise<void> {
    const main = await this.harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
    if (main === undefined) return;
    const doc = await this.harness.snapshot(SubagentReportsDoc, BACKGROUND_CONTEXT);
    for (const [id, report] of Object.entries(doc?.reports ?? {})) {
      if (report.deliveredAt !== null) continue;
      await this.harness.commit(async (tx) => {
        const reports = await tx.doc(SubagentReportsDoc);
        const pending = reports.reports[id];
        if (pending?.deliveredAt !== null) return;
        // A runtime that already sent the report used the same request ID.
        await main.admit(tx, reportSubmission(pending));
        pending.deliveredAt = Date.now();
      }, BACKGROUND_CONTEXT);
    }
  }

  /** Record the root conversation as `agent:main:main` if it is not in the store yet. */
  /**
   * One-shot repair for rows written before #52: clear phases that survived a terminal
   * transition. Idempotent — a normalised store writes nothing.
   */
  async normalizePhases(): Promise<string[]> {
    let repaired: string[] = [];
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      repaired = normalizeSessionPhases(doc.sessions);
    }, BACKGROUND_CONTEXT);
    if (repaired.length > 0) {
      console.log(
        `[pi-phoenix] Cleared stale session phase on ${String(repaired.length)} row(s): ${repaired.join(", ")}`,
      );
    }
    return repaired;
  }

  /** The session that owns a conversation, or null for a conversation this runtime does not track. */
  async sessionKeyForConversation(
    conversationId: ConversationId,
    io?: SessionIo,
  ): Promise<string | null> {
    const sessions = io === undefined ? await this.readAll() : await io.snapshotSessions();
    const record = Object.values(sessions).find((row) => row.conversationId === conversationId);
    return record?.key ?? null;
  }

  /**
   * Send a durable message from one session to another (#128).
   *
   * The message is an **admission** into the target's conversation — the same mechanism
   * `subagent_steer` uses — so it survives a restart exactly like the target's own input, and its
   * `requestId` (`msg:<from>:<seq>`) makes a replay deliver it once. The origin is stamped at the
   * admission, not by the tool: a child-authored message renders as a subagent message and can
   * never appear as an owner turn.
   */
  async sendMessage(
    input: {
      fromConversationId: ConversationId;
      to: string;
      body: string;
      replyWithinMs?: number | undefined;
    },
    io?: SessionIo,
  ): Promise<SessionSendResult> {
    const commit = io?.commit ?? ((change) => this.harness.commit(change, BACKGROUND_CONTEXT));
    const snapshotMessages =
      io?.snapshotMessages ??
      (async () => this.harness.snapshot(SessionMessagesDoc, BACKGROUND_CONTEXT));
    const readSessions = io?.snapshotSessions ?? (async () => this.readAll());
    const fromKey = await this.sessionKeyForConversation(input.fromConversationId);
    if (fromKey === null) {
      return {
        ok: false,
        error: "This conversation is not a registered session, so it has no address to send from.",
      };
    }
    const sessions = await readSessions();
    const sender = sessions[fromKey];
    if (sender === undefined) return { ok: false, error: `Unknown session "${fromKey}".` };
    const target = resolveMessageTarget(
      input.to,
      { key: sender.key, parentKey: sender.parentKey },
      new Map(
        Object.values(sessions).map((record) => [
          record.key,
          { parentKey: record.parentKey, kind: record.kind },
        ]),
      ),
      MAIN_SESSION_KEY,
    );
    if (!target.ok) return { ok: false, error: target.reason };
    const targetRecord = sessions[target.key];
    const conversation =
      targetRecord === undefined
        ? undefined
        : await this.harness.conversation(targetRecord.conversationId, BACKGROUND_CONTEXT);
    if (conversation === undefined) {
      return {
        ok: false,
        error: `Session "${target.key}" has no conversation to admit a message into.`,
      };
    }

    const sentAt = this.clock();
    // Two text-level defences (#128 review P1-1, P1-3), both applied to the **body** before it is
    // admitted: a marker inside the body is defanged so it cannot forge a second provenance claim,
    // and the body is fenced as untrusted data — otherwise `curl hostile-page` → `session_send` was
    // a one-hop way to launder fenced content into `main` unfenced.
    const body = markUntrusted(neutralizeOriginMarkers(input.body.trim()), {
      tool: "session_send",
    });
    const outcome = await commit(async (tx) => {
      const doc = await tx.doc(SessionMessagesDoc);
      const own = Object.values(doc.messages).filter((message) => message.from === fromKey);
      const hops = hopCountFor(doc.messages, fromKey);
      const gate = checkMessageGate({
        body: input.body,
        hops,
        sent: own.length,
        tokens: own.reduce((sum, message) => sum + estimateMessageTokens(message.body), 0),
        recent: sentSince(doc.messages, fromKey, sentAt - MESSAGE_WINDOW_MS),
      });
      if (!gate.ok) return { ok: false as const, error: gate.reason };
      const seq = doc.nextSeq;
      const id = `${fromKey}:${String(seq)}`;
      const origin: MessageOrigin = { source: "subagent", sessionKey: fromKey };
      // `deliveredAt` means "an admission was placed" (#128 review P2-2). Read the request id first —
      // reads are legal before a commit's first write — so a silent dedupe is recorded as *not*
      // delivered rather than as delivered. It cannot normally happen: the sequence comes from the
      // same commit, so a retry always allocates a new id.
      const duplicate = await tx.submissionByRequest(
        (targetRecord?.conversationId ?? 0) as ConversationId,
        `msg:${id}`,
      );
      if (duplicate === undefined) {
        await conversation.admit(tx, {
          type: "input",
          content: withOriginMarker(
            `✉️ Message from ${fromKey} (hop ${String(hops)}/${String(MAX_MESSAGE_HOPS)}):\n${body}`,
            origin,
          ),
          requestId: `msg:${id}`,
          entry: originEntry(origin),
          whenBusy: "followUp",
        });
      }
      doc.messages[id] = {
        id,
        from: fromKey,
        to: target.key,
        body: input.body.trim(),
        hops,
        createdAt: sentAt,
        deliveredAt: duplicate === undefined ? sentAt : null,
        readAt: null,
      };
      doc.nextSeq = seq + 1;
      return { ok: true as const, id, hops };
    });
    if (!outcome.ok) {
      this.auditSession("message-blocked", `Refused a message from ${fromKey}: ${outcome.error}`, {
        from: fromKey,
        to: target.key,
      });
      return { ok: false, error: outcome.error };
    }

    const waitMs = capReplyWait(input.replyWithinMs);
    const reply =
      waitMs === 0 ? null : await this.waitForReply(outcome.id, waitMs, snapshotMessages);
    this.auditSession("message", `${fromKey} → ${target.key} (hop ${String(outcome.hops)})`, {
      from: fromKey,
      to: target.key,
      id: outcome.id,
      hops: outcome.hops,
    });
    return { ok: true, id: outcome.id, to: target.key, hops: outcome.hops, reply };
  }

  /**
   * Wait for the target to answer, at most `waitMs`. Real time on purpose: this waits for another
   * session's work, not for a policy decision, and the caller only ever waits a capped amount.
   */
  private async waitForReply(
    messageId: string,
    waitMs: number,
    snapshotMessages: SessionIo["snapshotMessages"],
  ): Promise<string | null> {
    const deadline = Date.now() + waitMs;
    const original = await snapshotMessages();
    const sent = original?.messages[messageId];
    if (sent === undefined) return null;
    for (;;) {
      const doc = await snapshotMessages();
      const reply = Object.values(doc?.messages ?? {}).find(
        (message) =>
          message.from === sent.to &&
          message.to === sent.from &&
          message.createdAt >= sent.createdAt,
      );
      if (reply !== undefined) return reply.body;
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  /** Messages addressed to a session, oldest first; marks them read unless asked not to. */
  async readInbox(
    input: {
      conversationId: ConversationId;
      since?: number | undefined;
      markRead?: boolean | undefined;
    },
    io?: SessionIo,
  ): Promise<{ key: string | null; messages: SessionMessage[] }> {
    const key = await this.sessionKeyForConversation(input.conversationId);
    if (key === null) return { key: null, messages: [] };
    const commit = io?.commit ?? ((change) => this.harness.commit(change, BACKGROUND_CONTEXT));
    const snapshotMessages =
      io?.snapshotMessages ??
      (async () => this.harness.snapshot(SessionMessagesDoc, BACKGROUND_CONTEXT));
    const doc = await snapshotMessages();
    const messages = inboxMessages(doc?.messages ?? {}, key, input.since);
    if (input.markRead !== false && messages.length > 0) {
      await commit(async (tx) => {
        const current = await tx.doc(SessionMessagesDoc);
        const now = this.clock();
        for (const message of messages) {
          const stored = current.messages[message.id];
          if (stored !== undefined && stored.readAt === null) stored.readAt = now;
        }
      });
    }
    return { key, messages };
  }

  /** Audit one supervisor decision (nudge/reclaim/lease alarm); best effort, never fatal. */
  private auditSession(action: string, summary: string, details: Record<string, unknown>): void {
    if (this.auditPath === undefined) return;
    try {
      appendAuditEvent(this.auditPath, {
        timestamp: new Date(this.clock()).toISOString(),
        type: "session",
        summary,
        details: { action, ...details },
      });
    } catch {
      // The audit trail is a diagnostic; losing one line must not stop the supervisor.
    }
  }

  /**
   * One supervisor pass (#126): nudge sessions that went idle, reclaim the ones that stayed idle
   * after their nudges. Cheap by construction — a map scan plus a decision per row; it writes only
   * when it acts, which is why the timer that drives it cannot busy-loop on the store.
   */
  async supervisorTick(
    nowMs: number = this.clock(),
  ): Promise<{ nudged: string[]; reclaimed: string[] }> {
    const config = this.supervisorSettings();
    if (!config.enabled) return { nudged: [], reclaimed: [] };
    // One pass at a time: a slow tick (harness inspection, reports) must not overlap the next one
    // and decide on the same snapshot twice.
    if (this.supervisorRunning) return { nudged: [], reclaimed: [] };
    this.supervisorRunning = true;
    try {
      return await this.supervisorPass(config, nowMs);
    } finally {
      this.supervisorRunning = false;
    }
  }

  private supervisorRunning = false;

  private async supervisorPass(
    config: SessionSupervisorConfig,
    nowMs: number,
  ): Promise<{ nudged: string[]; reclaimed: string[] }> {
    const sessions = await this.readAll();
    const live = await this.liveRunKeys(sessions);
    const nudged: string[] = [];
    const reclaimed: string[] = [];
    for (const record of Object.values(sessions)) {
      const action = decideSupervisorAction(
        { ...record, liveRun: live.has(record.key) },
        nowMs,
        config,
      );
      if (action.kind === "nudge") {
        if (await this.nudgeSession(record.key, nowMs, action.idleMs)) nudged.push(record.key);
      } else if (action.kind === "reclaim") {
        if (await this.reclaimSession(record.key, nowMs, action.reason)) {
          reclaimed.push(record.key);
        }
      }
    }
    await this.alarmOnExpiredLease(sessions, nowMs);
    return { nudged, reclaimed };
  }

  /** Sessions with a run in progress right now (#126) — the same evidence the tick decides on. */
  async liveSessions(): Promise<Set<string>> {
    return this.liveRunKeys(await this.readAll());
  }

  /**
   * Sessions with a run in progress right now (#126 review P1-1).
   *
   * The activity hooks fire at a stream's *edges* — `beforeRequest` before one provider attempt and
   * `afterResponse` after its terminal message — so a long reasoning stream, a retry backoff or a
   * deferred poll is silent for its whole duration. Wall-clock idleness therefore cannot tell "working"
   * from "gone"; the harness can. A **placed** submission is a run that has started and not settled,
   * and a task whose invocation is `running` is code executing right now.
   *
   * Deliberately *not* "the task is non-terminal": a task parked on a signal that will never fire is
   * exactly the wedge this supervisor exists to find, and treating it as work would mute the feature.
   * Queued-but-unplaced inputs are not work either — `conversation.abort()` withdraws them.
   */
  private async liveRunKeys(sessions: Record<string, SessionRecord>): Promise<Set<string>> {
    const inspection = await this.harness.inspect(BACKGROUND_CONTEXT);
    const busy = new Set<ConversationId>();
    for (const submission of inspection.submissions) {
      if (submission.status === "placed") busy.add(submission.conversationId);
    }
    for (const task of inspection.tasks) {
      if (task.state.kind === "running") busy.add(task.record.conversationId);
    }
    const keys = new Set<string>();
    for (const record of Object.values(sessions)) {
      if (busy.has(record.conversationId)) keys.add(record.key);
    }
    return keys;
  }

  /**
   * A lease that expired *while its holder has a tool in flight* is the shape of the bug the
   * renewal in `noteActivity` fixes: two writers in the staging slot at once. Surface it instead of
   * letting `decideLease` treat the lease as free and silent.
   *
   * Raised **once per (key, expiry)** and to the owner (#126 review P1-5): a hung `bash` keeps the
   * lease expired for as long as it runs, so an undeduplicated alarm wrote an audit line every
   * minute, forever, to a file nobody reads — the failure was invisible on the surface the owner
   * actually looks at. `alarmOnExpiredLease` now admits one system message into the owner
   * conversation per stale lease and stays quiet until a different lease goes stale.
   */
  private async alarmOnExpiredLease(
    sessions: Record<string, SessionRecord>,
    nowMs: number,
  ): Promise<void> {
    const lease = await this.leaseStatus();
    if (lease.holder === null || lease.expiresAt > nowMs) return;
    const holder = sessions[lease.holder];
    if (holder === undefined || (holder.inFlightTools ?? 0) === 0) return;
    const alarmId = `${lease.holder}:${String(lease.expiresAt)}`;
    if (this.raisedAlarms.has(alarmId)) return;
    this.raisedAlarms.add(alarmId);
    const summary = `Staging lease of ${lease.holder} expired while ${String(holder.inFlightTools)} tool call(s) were in flight`;
    console.warn(`[pi-phoenix] ${summary}`);
    this.auditSession("lease-stale", summary, {
      key: lease.holder,
      inFlightTools: holder.inFlightTools,
      expiresAt: lease.expiresAt,
    });
    const main = await this.harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
    if (main === undefined) return;
    const text = [
      `⚠️ ${summary}.`,
      `That session is blocked on a tool call, not idle, so the supervisor will not reclaim it.`,
      `Its tools may still write to the staging slot while the lease is expired; the operator lever is \`subagent_lease_break\` once the call is known dead.`,
    ].join("\n");
    const origin: MessageOrigin = { source: "system", reason: "lease-stale" };
    await this.harness
      .commit(async (tx) => {
        await main.admit(tx, {
          type: "input",
          content: withOriginMarker(text, origin),
          requestId: `lease-stale:${alarmId}`,
          entry: originEntry(origin),
          whenBusy: "followUp",
        });
      }, BACKGROUND_CONTEXT)
      .catch((error: unknown) => {
        console.error("[pi-phoenix] Could not raise the lease alarm:", error);
      });
  }

  /**
   * Ask an idle-but-running session what it is doing. Delivered as a durable admission (a stable
   * request id per attempt, so a replay cannot duplicate it) rather than a steer: the session looks
   * idle precisely because no turn is in flight.
   *
   * The nudge carries a system origin (#126 review P2). Without it the model saw a plain owner turn
   * — the exact forgery #76's `originEntry` exists to prevent, from the one component that can wake a
   * session on its own. The attempt number is read *and* incremented inside one commit, so two
   * overlapping ticks cannot deliver one nudge and count two.
   */
  async nudgeSession(key: string, nowMs: number, idleMs: number): Promise<boolean> {
    const record = await this.get(key);
    if (record === undefined || record.state !== "running") return false;
    const conversation = await this.harness.conversation(record.conversationId, BACKGROUND_CONTEXT);
    if (conversation === undefined) return false;
    const attempt = (record.nudges ?? 0) + 1;
    const origin: MessageOrigin = { source: "system", reason: "session-supervisor" };
    try {
      await conversation.submit(
        {
          type: "input",
          content: withOriginMarker(nudgeText(idleMs), origin),
          requestId: `nudge:${key}:${String(attempt)}`,
          entry: originEntry(origin),
          whenBusy: "followUp",
        },
        BACKGROUND_CONTEXT,
      );
    } catch (error) {
      console.warn(
        `[pi-phoenix] Nudge of ${key} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
    const counted = await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      const current = doc.sessions[key];
      if (current === undefined || current.state !== "running") return false;
      current.nudges = attempt;
      current.lastNudgedAt = nowMs;
      return true;
    }, BACKGROUND_CONTEXT);
    if (!counted) return false;
    this.auditSession("nudge", `Nudged ${key}: idle ${formatIdleDuration(idleMs)}`, {
      key,
      attempt,
      idleMs,
    });
    return true;
  }

  /**
   * Reclaim a wedged session (#126). The state becomes `failed` **and the report goes out in the
   * same commit**: a session has no way to speak once its run is gone, so a reclaim that only flips
   * the row turns a silent hang into a silent kill (finding a).
   *
   * It also **aborts the run**, not just the task (#126 review P0-2). `close()` has always done
   * both; the reclaim did only `abortTask`, which neutralises the `phoenix.subagent` task while the
   * conversation run keeps burning tokens, keeps calling tools against the staging slot after the
   * lease was released, and keeps bumping a counter nobody watches. A false reclaim was therefore
   * strictly worse than the hang it replaced: a silent kill *plus* an orphan.
   */
  async reclaimSession(key: string, nowMs: number, reason: string): Promise<boolean> {
    const config = this.supervisorSettings();
    const main = await this.harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
    const record = await this.get(key);
    if (record === undefined || record.state !== "running") return false;
    const taskId = record.taskId;
    const conversation = await this.harness.conversation(record.conversationId, BACKGROUND_CONTEXT);
    // Read outside the commit: a harness read inside a commit waits for that commit's own line.
    const stillRunning = await this.liveRunKeys(await this.readAll());
    if (stillRunning.has(key)) return false;
    const reclaimed = await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      const current = doc.sessions[key];
      // Re-read inside the commit: the decision came from a snapshot taken before this pass, and the
      // session may have settled, started a tool call, or come back to life since (#126 review P1-3).
      if (current === undefined || current.state !== "running") return false;
      if (sessionInFlightTools(current) > 0) return false;
      if (nowMs - sessionActivityAt(current) < config.idleReclaimMs) return false;
      if (current.taskId !== null) {
        await admitReport(
          tx,
          main,
          {
            id: `${key}:task:${current.taskId}:reclaim`,
            key,
            status: "failed",
            summary: `Stopped: ${reason}`,
            createdAt: nowMs,
            deliveredAt: null,
          },
          nowMs,
        );
      }
      current.state = "failed";
      // A reclaim is a wedge, not a cap stop: it must not offer a resume (#141).
      current.continuable = false;
      current.lastError = reason;
      current.inFlightTools = 0;
      current.updatedAt = nowMs;
      normalizeSessionPhase(current);
      releaseLease(await tx.doc(SessionLeaseDoc), key);
      return true;
    }, BACKGROUND_CONTEXT);
    if (!reclaimed) return false;
    // Then stop the work itself. Both halves are needed and they are not interchangeable:
    // `abortTask` settles the task (its abort handler sees the row is no longer active and only
    // releases the lease), `conversation.abort({background: true})` withdraws queued inputs — the
    // nudge we just delivered, if any — and aborts live non-background work of the conversation.
    // The task is `background: true`, which is why it needs the explicit `abortTask` as well.
    if (taskId !== null) {
      await this.harness
        .abortTask(Number(taskId) as TaskId, BACKGROUND_CONTEXT)
        .catch(() => undefined);
    }
    await conversation?.abort(BACKGROUND_CONTEXT, { background: true }).catch((error: unknown) => {
      console.error(`[pi-phoenix] Could not abort the run of reclaimed ${key}:`, error);
    });
    this.auditSession("reclaim", `Reclaimed ${key}: ${reason}`, {
      key,
      reason,
      turns: record.turns,
      usedTokens: record.usedTokens,
      costUsd: record.costUsd,
    });
    return true;
  }

  /**
   * Boot sweep (#126): a session persisted as `running`/`waiting` when the process starts, whose
   * durable task can no longer progress, will never be settled by anything — mark it and say so.
   *
   * The premise this used to encode was wrong, and it cost accounting on every restart with an
   * in-flight session (#126 review P0-1). A pi-durable task is **durable**: `harness.resume()`
   * continues the run the last process left unfinished, that run finishes, and its `afterRun` then
   * finds the row already `failed` — so the settlement is skipped, `turns`/tokens/cost stay frozen,
   * and the row reports "interrupted by restart" instead of its real outcome. The sweep therefore
   * decides on **live task state**, not on the absence of a driver: a row whose task is
   * `pending`/`running`/`waiting`/`sleeping`/`completing` can still be resumed or finalised, and
   * sweeping it destroys work. Only `terminal` and `missing` are proof that nothing will ever settle
   * the row. A row that is merely ambiguous (task parked, run gone) is caught by the tick at T1/T2,
   * which nudges first, aborts the run properly, and admits the same report.
   *
   * Each swept row keeps its accounting (`turns`, tokens, cost) and its `lastSummary` — only the
   * claim changes — and gets the report a settle would have delivered, because a reclaim that stays
   * silent is worse than the hang it replaces (#126 finding a, `admitReport`). The lease is released
   * only for rows this pass actually swept.
   *
   * Idempotent, and gated by `sessions.supervisor.enabled`: an operator who turns the supervisor off
   * (the obvious escape hatch after a false reclaim) must not still get rows flipped at every boot.
   */
  async sweepOrphanedSessions(
    reason = "interrupted by restart",
  ): Promise<{ swept: string[]; reports: number }> {
    if (!this.supervisorSettings().enabled) return { swept: [], reports: 0 };
    const main = await this.harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
    const active = Object.values(await this.readAll()).filter((record) => isActive(record.state));
    const kept: SessionRecord[] = [];
    const orphaned: SessionRecord[] = [];
    for (const record of active) {
      if (taskMayResume(await this.taskStatusOf(record))) kept.push(record);
      else orphaned.push(record);
    }
    const swept: string[] = [];
    let reports = 0;
    for (const candidate of orphaned) {
      const key = candidate.key;
      // One commit per row: an admission writes before the record does, and a commit may not read a
      // table after its first write — so the admit has to be the first write of its own commit.
      const sweptThisRow = await this.harness.commit(async (tx) => {
        const doc = await tx.doc(SessionsDoc);
        const record = doc.sessions[key];
        // Re-read inside the commit: another boot phase may already have settled the row.
        if (record === undefined || !isActive(record.state) || record.taskId !== candidate.taskId) {
          return false;
        }
        const previous = record.state;
        const now = this.clock();
        const continuable = record.kind === "task" || record.kind === "worker";
        if (record.taskId !== null || continuable) {
          await admitReport(
            tx,
            main,
            {
              id: `${record.key}:task:${record.taskId ?? `boot:${record.updatedAt}`}:sweep`,
              key: record.key,
              status: "interrupted",
              continuable,
              summary: `Stopped: ${reason} while ${previous}${continuable ? ". Use subagent_continue to resume this conversation." : ""}`,
              createdAt: now,
              deliveredAt: null,
            },
            now,
          );
          reports += 1;
        }
        record.state = "interrupted";
        record.continuable = continuable;
        normalizeSessionPhase(record);
        record.lastError = `${reason} while ${previous}`;
        record.inFlightTools = 0;
        record.updatedAt = now;
        releaseLease(await tx.doc(SessionLeaseDoc), record.key);
        return true;
      }, BACKGROUND_CONTEXT);
      if (sweptThisRow) swept.push(key);
    }
    if (swept.length > 0) {
      console.log(
        `[pi-phoenix] Swept ${String(swept.length)} orphaned session(s) as ${reason}: ${swept.join(", ")}`,
      );
    }
    // Nothing is executing yet at boot, so a kept row cannot have a tool in flight: clear the
    // counter a crashed process may have left behind. Otherwise one leaked increment exempts that
    // session from the supervisor forever (#130 re-review of P1-4).
    if (kept.length > 0) {
      await this.harness.commit(async (tx) => {
        const sessions = await tx.doc(SessionsDoc);
        for (const previous of kept) {
          const record = sessions.sessions[previous.key];
          if (
            record === undefined ||
            !isActive(record.state) ||
            record.taskId === null ||
            record.taskId !== previous.taskId
          )
            continue;
          record.inFlightTools = 0;
          record.restartRecovery = {
            taskId: record.taskId,
            at: this.clock(),
            uncertainTools:
              record.restartRecovery?.taskId === record.taskId
                ? record.restartRecovery.uncertainTools
                : [],
          };
        }
        return undefined;
      }, BACKGROUND_CONTEXT);
      for (const record of kept) {
        this.auditSession(
          "restart-recovery",
          `Durable task recovered after restart for ${record.key}`,
          {
            key: record.key,
            taskId: record.taskId,
          },
        );
      }
    }
    return { swept, reports };
  }

  /**
   * The durable task status behind a row, or `missing` — never throws, because a boot phase must not
   * fail over a diagnostic.
   */
  private async taskStatusOf(record: SessionRecord): Promise<DurableTaskStatus> {
    if (record.taskId === null) return "missing";
    const task = await this.harness
      .getTask(Number(record.taskId) as TaskId, BACKGROUND_CONTEXT)
      .catch(() => undefined);
    return task === undefined ? "missing" : task.state.status;
  }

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
      phase: null,
      lastCompactedAt: null,
      taskId: null,
      budgetTokens: null,
      usdBudget: null,
      maxTurns: null,
      usedTokens: 0,
      costUsd: 0,
      costKnown: true,
      turns: 0,
      lastActivityAt: now,
      inFlightTools: 0,
    };
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      doc.sessions[MAIN_SESSION_KEY] = record;
    }, BACKGROUND_CONTEXT);
    return record;
  }

  private async createWorkerConversation(
    tx: Tx,
    persona: string,
    model: SessionModelRef | null,
    owner?: TaskId,
    maxTurns?: number | null,
    readOnly?: boolean,
  ): Promise<ConversationId> {
    const removedTools = [
      ...toolRegistrations(this.registry, SUBAGENT_FORBIDDEN_TOOLS),
      ...(readOnly === true ? toolRegistrations(this.registry, READ_ONLY_FORBIDDEN_TOOLS) : []),
    ];
    const { id } = await tx.createConversation({
      ownership: owner === undefined ? { kind: "ownerless" } : { kind: "task", taskId: owner },
    });
    await configure(tx, id, {
      cwd: this.stagingDir,
      ...(model === null ? {} : { model }),
      ...(removedTools.length === 0 ? {} : { tools: { remove: removedTools } }),
      // #114: the cap the row promises must also bound turns *inside* one run. The task phase only
      // checks it between runs, so a subagent with `maxTurns: 2` could take fifty tool rounds in a
      // single run. Only `spawn` knows the cap at creation time; `spawnWarm` reconfigures instead.
      ...(maxTurns === undefined || maxTurns === null ? {} : { maxTurns }),
    });
    const role = await tx.doc(ConversationRoleDoc, id);
    role.role = "owner";
    role.userId = this.ownerUserId;
    (await tx.doc(ConversationPersonaDoc, id)).name = persona;
    return id;
  }

  /** Create an independent chat row and its owner-role conversation. */
  async createChat(input: ChatSessionInput = {}): Promise<SessionRecord> {
    const title = input.title?.trim() || "New chat";
    const persona = input.persona?.trim() || this.defaultPersona;
    const model = input.model === undefined ? this.defaultModel : input.model;
    return this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      const key = nextChatKey(doc.sessions, title);
      const conversationId = await this.createWorkerConversation(tx, persona, model);
      const now = Date.now();
      const record: SessionRecord = {
        key,
        conversationId,
        parentKey: MAIN_SESSION_KEY,
        kind: "chat",
        state: "idle",
        phase: null,
        title,
        task: "",
        persona,
        model,
        createdAt: now,
        updatedAt: now,
        lastSummary: null,
        lastError: null,
        lastCompactedAt: null,
        taskId: null,
        budgetTokens: null,
        usdBudget: null,
        maxTurns: null,
        usedTokens: 0,
        costUsd: 0,
        costKnown: true,
        turns: 0,
        lastActivityAt: now,
        inFlightTools: 0,
      };
      doc.sessions[key] = record;
      return record;
    }, BACKGROUND_CONTEXT);
  }

  async spawn(input: SpawnSessionInput): Promise<SessionRecord> {
    const task = input.task.trim();
    if (task === "") throw new Error("A subagent task description is required.");

    const slug = input.slug?.trim() || slugifySessionName(input.title ?? task);
    const persona = input.persona?.trim() || this.defaultPersona;
    const model = input.model === undefined ? this.defaultModel : input.model;

    return this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      const active = Object.values(doc.sessions).filter(
        (session) => session.kind !== "main" && isActive(session.state),
      );
      if (active.length >= this.maxConcurrent) {
        throw new Error(
          `Concurrency cap reached (${String(active.length)}/${String(this.maxConcurrent)} subagents active). Close one with subagent_close first.`,
        );
      }
      const key = nextSessionKey(doc.sessions, SESSION_AGENT, slug);
      const taskId = await tx.createTask(
        this.subagentTask,
        { key },
        {
          conversationId: ROOT_CONVERSATION_ID,
          ownership: { kind: "conversation" },
          background: true,
        },
      );
      const conversationId = await this.createWorkerConversation(
        tx,
        persona,
        model,
        taskId,
        input.maxTurns,
        input.readOnly,
      );
      const now = Date.now();
      const record: SessionRecord = {
        key,
        conversationId,
        parentKey: MAIN_SESSION_KEY,
        kind: "task",
        state: "running",
        phase: "awaiting-run",
        title: input.title?.trim() || task.slice(0, 80),
        task,
        persona,
        model,
        createdAt: now,
        updatedAt: now,
        lastSummary: null,
        lastError: null,
        lastCompactedAt: null,
        taskId: String(taskId),
        budgetTokens: input.budgetTokens ?? null,
        usdBudget: input.usdBudget ?? null,
        maxTurns: input.maxTurns ?? null,
        ...(input.readOnly === true ? { readOnly: true } : {}),
        usedTokens: 0,
        costUsd: 0,
        costKnown: true,
        turns: 0,
        lastActivityAt: now,
        inFlightTools: 0,
      };
      doc.sessions[key] = record;
      return record;
    }, BACKGROUND_CONTEXT);
  }

  private async conversationFor(key: string): Promise<Conversation | undefined> {
    const record = await this.get(key);
    if (record === undefined) return undefined;
    return this.harness.conversation(record.conversationId, BACKGROUND_CONTEXT);
  }

  private async updateState(
    key: string,
    patch: Partial<Pick<SessionRecord, "state" | "lastSummary" | "lastError" | "continuable">>,
  ): Promise<void> {
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      const record = doc.sessions[key];
      if (record === undefined) return;
      Object.assign(record, patch, { updatedAt: Date.now() });
      // #52: `state` is authoritative; a phase may only outlive a write while busy.
      normalizeSessionPhase(record);
    }, BACKGROUND_CONTEXT);
  }

  /**
   * Send a steering message into a session's conversation.
   *
   * `fromConversationId` is the caller, and it decides the provenance (#128 review P0). Before this,
   * `steer` submitted a plain `{type: "input"}` with no entry, and the harness then appends a
   * `UserEntry` — byte-for-byte what the owner typing looks like. A child could therefore steer a
   * sibling or a browser chat with owner-voiced text, which is the one thing #128 promised could not
   * happen. The owner conversation still steers as itself (that *is* an owner turn); anything else is
   * stamped as a subagent message, and a caller that is not a registered session is refused.
   *
   * It also refuses a session that is not active instead of silently *starting* it: `whenBusy: "steer"`
   * on an idle conversation places an ordinary input and runs it, which is not steering and is what
   * `session_send` is for.
   */
  async steer(
    key: string,
    message: string,
    fromConversationId?: ConversationId,
  ): Promise<SessionActionResult> {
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
    const target = await this.get(key);
    const fromKey =
      fromConversationId === undefined
        ? null
        : await this.sessionKeyForConversation(fromConversationId);
    const isOwnerTurn =
      fromConversationId === undefined || fromConversationId === ROOT_CONVERSATION_ID;
    if (!isOwnerTurn && fromKey === null) {
      return {
        ok: false,
        error: "This conversation is not a registered session, so it cannot steer another one.",
      };
    }
    // A session may only steer a session that is *running*; waking an idle one is `session_send`'s
    // job, and `whenBusy: "steer"` on an idle conversation would place an ordinary input and run it.
    // The owner keeps the old behaviour: `/agent <key> <message>` is an intentional wake.
    if (!isOwnerTurn && (target === undefined || !isActive(target.state))) {
      return {
        ok: false,
        error: `Session "${key}" is not running (${target?.state ?? "unknown"}). Use session_send to leave it a message instead.`,
      };
    }
    const origin: MessageOrigin = isOwnerTurn
      ? { source: "browser" }
      : { source: "subagent", sessionKey: fromKey ?? "agent:unknown" };
    try {
      await conversation.submit(
        {
          type: "input",
          content: isOwnerTurn
            ? message.trim()
            : withOriginMarker(
                `Steer from ${fromKey ?? "another session"}:\n${message.trim()}`,
                origin,
              ),
          requestId: `steer:${key}:${String(Date.now())}`,
          ...(isOwnerTurn ? {} : { entry: originEntry(origin) }),
          whenBusy: "steer",
        },
        BACKGROUND_CONTEXT,
      );
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    // A steer starts a run on a row that may have been *paused* (`continuable: true`, #141). The
    // flag has to die with the pause: while it lingers on a `running` row, `continueSession()` will
    // happily start a second run on a session that is already executing.
    await this.updateState(key, { state: "running", continuable: false });
    return { ok: true };
  }

  /**
   * Resume a session that stopped at its tool-round cap (#141).
   *
   * The mechanism is the harness's own: a `continue` submission starts a run on the context as it
   * stands, so the model answers the tool results of the round that hit the cap instead of being
   * handed the task description again. Its round counter restarts at zero (`LiveRun.turns`), which is
   * the "one more turn budget" — the cap stays exactly where the caller put it, because silently
   * raising it would erode a limit they chose.
   *
   * Every refusal here mirrors a gate the run itself applies, so the owner is never told "resumed"
   * and then handed a second failure in the same breath: not continuable, a durable task that can
   * still settle, a budget that is exhausted, a staging lease held by a live writer, or the
   * concurrency cap.
   */
  async continueSession(key: string): Promise<SessionContinueResult> {
    if (parseSessionKey(key) === undefined) {
      return {
        ok: false,
        error: `Invalid session key "${key}". Expected agent:<agent>:<session>.`,
      };
    }
    if (key === MAIN_SESSION_KEY) {
      return {
        ok: false,
        error:
          "The main session has no durable task to continue — a normal turn already resumes it.",
      };
    }
    const record = await this.get(key);
    if (record === undefined) return { ok: false, error: `Unknown session "${key}".` };
    if (!sessionIsContinuable(record)) {
      return {
        ok: false,
        error: `Session "${key}" is not resumable (state ${record.state}). Only interrupted sessions and sessions paused at the tool-round cap can continue.`,
      };
    }
    // A pause is only resumable when nothing else can still settle the row: a task that is parked,
    // sleeping or completing would race the new run for the same lease and the same conversation.
    const status = await this.taskStatusOf(record);
    if (taskMayResume(status)) {
      return {
        ok: false,
        error: `Session "${key}" still has a ${status} durable task; wait for it to settle before resuming.`,
      };
    }
    const conversation = await this.conversationFor(key);
    if (conversation === undefined) {
      return { ok: false, error: `Session "${key}" has no conversation to resume.` };
    }
    const now = this.clock();
    const outcome = await this.harness.commit(async (tx): Promise<SessionContinueResult> => {
      const sessions = await tx.doc(SessionsDoc);
      const current = sessions.sessions[key];
      // Re-read inside the commit: the row may have been closed, pruned or settled since the reads above.
      if (current === undefined) return { ok: false, error: `Unknown session "${key}".` };
      if (!sessionIsContinuable(current)) {
        return {
          ok: false,
          error: `Session "${key}" is not resumable anymore (state ${current.state}).`,
        };
      }
      // The warm worker's conversation is reused across tasks, so its accounting is per run, not
      // per conversation (#114). A resume without the reset would read the previous task's
      // cumulative usage against this run's budget and refuse a session that has nothing wrong with
      // it, and the previous task's round cap would apply to the resumed run.
      //
      // It is applied to a *view* first and only written after every gate below has passed: a
      // `harness.commit` callback commits whatever it returns (only a throw discards), so mutating
      // `current` before the budget/lease/concurrency refusals would let a refused resume zero the
      // accounting of the row it refused to touch (#144 review P1-1).
      const resetWorker = current.kind === "worker";
      const gated = resetWorker
        ? { ...current, usedTokens: 0, costUsd: 0, costKnown: true }
        : current;
      const budgetStop = budgetStopReason(gated, this.budgetDefaults);
      if (budgetStop !== null) {
        return { ok: false, error: `Cannot resume "${key}": ${budgetStop}.` };
      }
      const lease = await tx.doc(SessionLeaseDoc);
      if (
        current.readOnly !== true &&
        (await leaseHeldByOther(tx, lease.lease, sessions.sessions, key, now))
      ) {
        return {
          ok: false,
          error: `Cannot resume "${key}": the staging lease is held by ${lease.lease.holder ?? "another session"}. Wait for it to finish, or clear a wedged one with subagent_lease_break.`,
        };
      }
      const active = Object.values(sessions.sessions).filter(
        (row) => row.kind !== "main" && isActive(row.state),
      );
      if (active.length >= this.maxConcurrent) {
        return {
          ok: false,
          error: `Cannot resume "${key}": concurrency cap reached (${String(active.length)}/${String(this.maxConcurrent)} sessions active). Close one with subagent_close first.`,
        };
      }
      const taskId = await tx.createTask(
        this.subagentTask,
        { key, resume: true },
        {
          conversationId: ROOT_CONVERSATION_ID,
          ownership: { kind: "conversation" },
          background: true,
        },
      );
      if (resetWorker) {
        await configure(tx, current.conversationId, { maxTurns: current.maxTurns ?? null });
        current.usedTokens = 0;
        current.costUsd = 0;
        current.costKnown = true;
      }
      current.taskId = String(taskId);
      current.state = "running";
      current.phase = "awaiting-run";
      current.continuable = false;
      current.lastError = null;
      current.inFlightTools = 0;
      // A resumed run has not been idle since "forever": the supervisor's nudge count belongs to the
      // previous run and would otherwise let it reclaim this one at its first idle window.
      current.nudges = 0;
      current.lastNudgedAt = null;
      current.lastActivityAt = now;
      current.updatedAt = now;
      return { ok: true, record: { ...current } };
    }, BACKGROUND_CONTEXT);
    if (outcome.ok) {
      this.auditSession(
        "continue",
        `Resumed ${key} after ${record.state === "interrupted" ? "a restart" : "a turn-limit stop"}`,
        {
          key,
          taskId: outcome.record.taskId,
          turns: outcome.record.turns,
          usedTokens: outcome.record.usedTokens,
          costUsd: outcome.record.costUsd,
        },
      );
    }
    return outcome;
  }

  /**
   * Clear a wedged lease. Used by the operator lever when a holder is parked at the turn
   * boundary (or died) and blocks every other worker from writing the staging slot.
   */
  async breakLease(reason = "force-released by operator"): Promise<{ released: string | null }> {
    return this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionLeaseDoc);
      const holder = doc.lease.holder;
      if (holder === null) return { released: null };
      const sessions = await tx.doc(SessionsDoc);
      const record = sessions.sessions[holder];
      if (record !== undefined) {
        record.lastError = `staging lease ${reason}`;
        record.updatedAt = Date.now();
      }
      doc.lease = { holder: null, acquiredAt: 0, expiresAt: 0, renewedAt: 0 };
      return { released: holder };
    }, BACKGROUND_CONTEXT);
  }

  async leaseStatus(): Promise<{ holder: string | null; expiresAt: number }> {
    const doc = await this.harness.snapshot(SessionLeaseDoc, BACKGROUND_CONTEXT);
    return { holder: doc?.lease.holder ?? null, expiresAt: doc?.lease.expiresAt ?? 0 };
  }

  /** Pre-create (or reuse) the warm worker conversation; returns its row. */
  async ensureWarmWorker(): Promise<SessionRecord> {
    return this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      const existing = doc.sessions[WORKER_SESSION_KEY];
      if (existing !== undefined) return { ...existing };
      const conversationId = await this.createWorkerConversation(
        tx,
        this.defaultPersona,
        this.defaultModel,
      );
      const now = Date.now();
      const record: SessionRecord = {
        key: WORKER_SESSION_KEY,
        conversationId,
        parentKey: MAIN_SESSION_KEY,
        kind: "worker",
        state: "idle",
        phase: null,
        title: "warm worker",
        task: "",
        persona: this.defaultPersona,
        model: this.defaultModel,
        createdAt: now,
        updatedAt: now,
        lastSummary: null,
        lastError: null,
        lastCompactedAt: null,
        taskId: null,
        budgetTokens: null,
        usdBudget: null,
        maxTurns: null,
        usedTokens: 0,
        costUsd: 0,
        costKnown: true,
        turns: 0,
        lastActivityAt: now,
        inFlightTools: 0,
      };
      doc.sessions[WORKER_SESSION_KEY] = record;
      return record;
    }, BACKGROUND_CONTEXT);
  }

  /**
   * Reuse the warm worker for a new task: the conversation (and its context) stays,
   * only the task text and the run bookkeeping are reset.
   */
  async spawnWarm(input: SpawnSessionInput): Promise<SessionRecord> {
    const task = input.task.trim();
    if (task === "") throw new Error("A subagent task description is required.");
    await this.ensureWarmWorker();
    const now = Date.now();
    return this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      const current = doc.sessions[WORKER_SESSION_KEY];
      if (current === undefined) throw new Error("Warm worker row disappeared.");
      if (isActive(current.state)) {
        throw new Error(
          `The warm worker is busy (${current.key}); use subagent_spawn for a parallel task.`,
        );
      }
      const taskId = await tx.createTask(
        this.subagentTask,
        { key: current.key },
        {
          conversationId: current.conversationId,
          ownership: { kind: "conversation" },
          background: true,
        },
      );
      // The warm conversation outlives the task, so its run cap has to be re-applied per run (#114).
      await configure(tx, current.conversationId, { maxTurns: input.maxTurns ?? null });
      const updated: SessionRecord = {
        ...current,
        task,
        state: "running",
        phase: "awaiting-run",
        taskId: String(taskId),
        budgetTokens: input.budgetTokens ?? null,
        usdBudget: input.usdBudget ?? null,
        maxTurns: input.maxTurns ?? null,
        // Per-run accounting (#114): `usedTokens`/`costUsd` are what the budget check reads when the
        // run starts, so carrying the previous run's totals over failed the second warm task
        // immediately with "token budget exhausted". `compactedUsageTokens` stays: it is a context
        // watermark, not run accounting. Note `UsageDoc` is cumulative per conversation, so after a
        // run these fields report the conversation total again — a residual of the shared
        // conversation, not of this reset.
        usedTokens: 0,
        costUsd: 0,
        costKnown: true,
        turns: 0,
        lastActivityAt: now,
        inFlightTools: 0,
        // A reused worker starts a new task: nothing about the previous idle stretch applies.
        nudges: 0,
        lastNudgedAt: null,
        lastSummary: null,
        lastError: null,
        // A fresh task on the warm worker: whatever the previous run left paused does not apply (#141).
        continuable: false,
        updatedAt: now,
      };
      // A warm run is never read-only: the same conversation is reused for a writing task next, and
      // skipping the write lease is only safe when the task itself promised not to write.
      if (current.readOnly === true) delete updated.readOnly;
      doc.sessions[current.key] = updated;
      return updated;
    }, BACKGROUND_CONTEXT);
  }

  /** Ask Pi Durable to compact an idle worker after enough new token usage. */
  async maybeCompact(key: string, options: { force?: boolean } = {}): Promise<boolean> {
    const record = await this.get(key);
    if (record === undefined || record.kind === "main") return false;
    if (isActive(record.state)) return false;
    if (options.force !== true && record.kind !== "worker") return false;
    if (record.usedTokens - (record.compactedUsageTokens ?? 0) < this.compactionThresholdTokens) {
      return false;
    }
    const conversation = await this.conversationFor(key);
    if (conversation === undefined) return false;
    const taskId = await conversation.compact(
      "Summarize what this worker accomplished, the files it touched and anything left unfinished.",
      BACKGROUND_CONTEXT,
    );
    const { state } = await this.harness.waitForTask(taskId, BACKGROUND_CONTEXT);
    if (state.outcome.status !== "completed") return false;
    const { entryId, submissionId } = state.outcome.result;
    if (entryId === undefined) {
      if (submissionId === undefined) return false;
      const submission = await this.harness.submission(submissionId, BACKGROUND_CONTEXT);
      if ((await submission?.wait(BACKGROUND_CONTEXT))?.status !== "done") return false;
    }
    return this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      const current = doc.sessions[key];
      if (current?.conversationId !== record.conversationId) return false;
      current.lastCompactedAt = Date.now();
      current.compactedUsageTokens = Math.max(current.compactedUsageTokens ?? 0, record.usedTokens);
      current.updatedAt = current.lastCompactedAt;
      return true;
    }, BACKGROUND_CONTEXT);
  }

  /** Apply the retention policy; `dryRun` returns the plan without touching anything. */
  async pruneSessions(options: { dryRun?: boolean } = {}): Promise<{
    plan: SessionPrunePlan;
    applied: boolean;
  }> {
    const sessions = await this.readAll();
    const plan = planSessionPrune(sessions, Date.now(), this.retention());
    if (options.dryRun === true) return { plan, applied: false };

    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      const now = Date.now();
      for (const key of plan.archive) {
        const record = doc.sessions[key];
        if (record !== undefined) {
          record.state = "archived";
          normalizeSessionPhase(record);
          record.updatedAt = now;
        }
      }
      for (const key of plan.delete) {
        delete doc.sessions[key];
      }
      // Reports of deleted sessions go too, so the queue cannot grow on ghosts.
      const reportsDoc = await tx.doc(SubagentReportsDoc);
      for (const [id, report] of Object.entries(reportsDoc.reports)) {
        if (plan.delete.includes(report.key)) delete reportsDoc.reports[id];
      }
    }, BACKGROUND_CONTEXT);
    return { plan, applied: true };
  }

  async close(
    key: string,
    options: { reason?: string } = {},
    hooks: { afterRead?: () => void | Promise<void> } = {},
  ): Promise<SessionActionResult> {
    if (key === MAIN_SESSION_KEY) {
      return { ok: false, error: "The main session cannot be closed." };
    }
    // A `subagent_continue` can replace the row's task between the read and the commit (#141
    // review). One retry converges: the second read sees the new `taskId` and closes *that* task.
    // Only a session that keeps being resumed loses the race twice, and that is an owner action
    // which is already gated and audit-logged, so reporting it honestly is enough.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const record = await this.get(key);
      const conversation =
        record === undefined
          ? undefined
          : await this.harness.conversation(record.conversationId, BACKGROUND_CONTEXT);
      if (record === undefined || conversation === undefined) {
        return { ok: false, error: `Unknown session "${key}".` };
      }
      if (record.taskId !== null) {
        const taskId = Number(record.taskId) as TaskId;
        const task = await this.harness.getTask(taskId, BACKGROUND_CONTEXT);
        if (task !== undefined && task.state.status !== "terminal") {
          await this.harness.abortTask(taskId, BACKGROUND_CONTEXT);
        }
      }
      await conversation.abort(BACKGROUND_CONTEXT, { background: true });
      await hooks.afterRead?.();
      const closed = await this.harness.commit(async (tx) => {
        const current = (await tx.doc(SessionsDoc)).sessions[key];
        // The row moved under us: reporting success would claim a session is closed while its new
        // run keeps going. Return false so the loop re-reads and closes the task that is there now.
        if (current?.taskId !== record.taskId || current.conversationId !== record.conversationId)
          return false;
        releaseLease(await tx.doc(SessionLeaseDoc), key);
        current.state = "done";
        current.continuable = false;
        normalizeSessionPhase(current);
        current.lastSummary = options.reason?.trim() || "closed";
        current.lastError = null;
        current.updatedAt = Date.now();
        return true;
      }, BACKGROUND_CONTEXT);
      if (closed) return { ok: true };
    }
    // Report what is actually observable rather than the state this call assumed.
    const fresh = await this.get(key);
    return {
      ok: false,
      error: `Session "${key}" was not closed: it is now ${fresh?.state ?? "unknown"} (task ${fresh?.taskId ?? "none"}). A resume replaced its task while close was running; its run was interrupted, so try again once it settles.`,
    };
  }
}
