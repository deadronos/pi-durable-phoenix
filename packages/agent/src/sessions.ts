import {
  type Conversation,
  type ConversationId,
  type Harness,
  type Registry,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  type SessionSupervisorConfig,
  type SessionSupervisorConfigInput,
  type SessionPrunePlan,
  type SessionModelRef,
  type SessionRecord,
} from "@pi-phoenix/core";

import {
  budgetStopReason,
  sessionBudgetLimits,
  usageTotals,
  type SessionBudgetLimits,
} from "./sessions/budget.ts";
import type { SessionMessage } from "./sessions/message-policy.ts";
import { DEFAULT_SESSION_RETENTION, type SessionRetentionConfig } from "./sessions/state.ts";
import type { DurableTaskStatus } from "./sessions/supervisor-policy.ts";

import { createSubagentTask } from "./sessions/subagent-task.ts";
import { READ_ONLY_FORBIDDEN_TOOLS, SUBAGENT_FORBIDDEN_TOOLS } from "./sessions/tools.ts";
import type {
  ChatSessionInput,
  SessionActionResult,
  SessionContinueResult,
  SessionIo,
  SessionManagerOptions,
  SessionWorktreesOptions,
  SessionSendResult,
  SpawnSessionInput,
} from "./sessions/types.ts";

import {
  auditSessionImpl,
  alarmOnExpiredLeaseImpl,
  liveRunKeysImpl,
  liveSessionsImpl,
  noteActivityImpl,
  nudgeSessionImpl,
  reclaimSessionImpl,
  supervisorPassImpl,
  supervisorSettingsImpl,
  supervisorTickImpl,
  sweepOrphanedSessionsImpl,
  taskStatusOfImpl,
  updateStateImpl,
} from "./sessions/supervisor.ts";
import { readInboxImpl, sendMessageImpl, waitForReplyImpl } from "./sessions/messaging.ts";
import {
  closeImpl,
  conversationForImpl,
  createChatImpl,
  createWorkerConversationImpl,
  continueSessionImpl,
  ensureMainImpl,
  ensureWarmWorkerImpl,
  spawnImpl,
  spawnWarmImpl,
  steerImpl,
} from "./sessions/lifecycle.ts";
import { releaseWorktreeImpl, sweepWorktreesImpl } from "./sessions/worktrees.ts";
import type { WorktreeSweepResult } from "./worktrees.ts";
import {
  breakLeaseImpl,
  getImpl,
  leaseStatusImpl,
  listImpl,
  maybeCompactImpl,
  normalizePhasesImpl,
  pruneSessionsImpl,
  readAllImpl,
  recoverReportsImpl,
  sessionKeyForConversationImpl,
} from "./sessions/maintenance.ts";

export {
  budgetStopReason,
  READ_ONLY_FORBIDDEN_TOOLS,
  sessionBudgetLimits,
  SUBAGENT_FORBIDDEN_TOOLS,
  usageTotals,
  type SessionBudgetLimits,
};
export { createSubagentTask, type SubagentTaskInput } from "./sessions/subagent-task.ts";
export type {
  ChatSessionInput,
  SessionActionResult,
  SessionContinueResult,
  SessionIo,
  SessionManagerOptions,
  SessionWorktreesOptions,
  SessionSendResult,
  SpawnSessionInput,
  SubagentTaskDeps,
} from "./sessions/types.ts";

/** `chat-<slug>`, then `chat-<slug>-2`, … within the persisted key pattern. */

/**
 * Sessions are conversations plus a row in `SessionsDoc` — see `docs/agents/sessions.md`.
 * P1 keeps this minimal: create/list/steer/close. Budgets, durable task execution,
 * warm pool, write lease and retention are tracked in the milestone's later issues.
 */

export class SessionManager {
  readonly harness: Harness;
  readonly registry: Registry;
  readonly defaultPersona: string;
  readonly ownerUserId: number;
  readonly defaultModel: SessionModelRef | null;
  readonly stagingDir: string;
  readonly subagentTask: ReturnType<typeof createSubagentTask>;
  readonly maxConcurrent: number;
  readonly retention: () => SessionRetentionConfig;
  readonly compactionThresholdTokens: number;
  readonly clock: () => number;
  readonly supervisorConfig: () => SessionSupervisorConfigInput | undefined;
  readonly budgetDefaults: SessionBudgetLimits;
  readonly auditPath: string | undefined;
  /** Where per-session git worktrees live (#158); undefined in builds without a workspace. */
  readonly worktrees: SessionWorktreesOptions | undefined;
  /** `(holder, expiresAt)` pairs already reported; one alarm per stale lease, not one per tick. */
  readonly raisedAlarms = new Set<string>();

  /** One supervisor pass at a time (it moved with the tick into `sessions/supervisor.ts`). */
  supervisorRunning = false;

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
    this.worktrees = options.worktrees;
  }

  supervisorSettings(): SessionSupervisorConfig {
    return supervisorSettingsImpl(this);
  }

  async noteActivity(
    conversationId: ConversationId,
    delta: 0 | 1 | -1 = 0,
    uncertainTool?: string,
  ): Promise<void> {
    return noteActivityImpl(this, conversationId, delta, uncertainTool);
  }

  async readAll(): Promise<Record<string, SessionRecord>> {
    return readAllImpl(this);
  }

  async list(): Promise<SessionRecord[]> {
    return listImpl(this);
  }

  async get(key: string): Promise<SessionRecord | undefined> {
    return getImpl(this, key);
  }

  async recoverReports(): Promise<void> {
    return recoverReportsImpl(this);
  }

  async normalizePhases(): Promise<string[]> {
    return normalizePhasesImpl(this);
  }

  async sessionKeyForConversation(
    conversationId: ConversationId,
    io?: SessionIo,
  ): Promise<string | null> {
    return sessionKeyForConversationImpl(this, conversationId, io);
  }

  async sendMessage(
    input: {
      fromConversationId: ConversationId;
      to: string;
      body: string;
      replyWithinMs?: number | undefined;
    },
    io?: SessionIo,
  ): Promise<SessionSendResult> {
    return sendMessageImpl(this, input, io);
  }

  async waitForReply(
    messageId: string,
    waitMs: number,
    snapshotMessages: SessionIo["snapshotMessages"],
  ): Promise<string | null> {
    return waitForReplyImpl(this, messageId, waitMs, snapshotMessages);
  }

  async readInbox(
    input: {
      conversationId: ConversationId;
      since?: number | undefined;
      markRead?: boolean | undefined;
    },
    io?: SessionIo,
  ): Promise<{ key: string | null; messages: SessionMessage[] }> {
    return readInboxImpl(this, input, io);
  }

  auditSession(action: string, summary: string, details: Record<string, unknown>): void {
    return auditSessionImpl(this, action, summary, details);
  }

  async supervisorTick(
    nowMs: number = this.clock(),
  ): Promise<{ nudged: string[]; reclaimed: string[] }> {
    return supervisorTickImpl(this, nowMs);
  }

  async supervisorPass(
    config: SessionSupervisorConfig,
    nowMs: number,
  ): Promise<{ nudged: string[]; reclaimed: string[] }> {
    return supervisorPassImpl(this, config, nowMs);
  }

  async liveSessions(): Promise<Set<string>> {
    return liveSessionsImpl(this);
  }

  async liveRunKeys(sessions: Record<string, SessionRecord>): Promise<Set<string>> {
    return liveRunKeysImpl(this, sessions);
  }

  async alarmOnExpiredLease(sessions: Record<string, SessionRecord>, nowMs: number): Promise<void> {
    return alarmOnExpiredLeaseImpl(this, sessions, nowMs);
  }

  async nudgeSession(key: string, nowMs: number, idleMs: number): Promise<boolean> {
    return nudgeSessionImpl(this, key, nowMs, idleMs);
  }

  async reclaimSession(key: string, nowMs: number, reason: string): Promise<boolean> {
    return reclaimSessionImpl(this, key, nowMs, reason);
  }

  async sweepOrphanedSessions(
    reason = "interrupted by restart",
  ): Promise<{ swept: string[]; reports: number }> {
    return sweepOrphanedSessionsImpl(this, reason);
  }

  async taskStatusOf(record: SessionRecord): Promise<DurableTaskStatus> {
    return taskStatusOfImpl(this, record);
  }

  /** Remove a settled session's worktree, keeping it while the row is still resumable (#158). */
  async releaseWorktree(key: string): Promise<void> {
    return releaseWorktreeImpl(this, key);
  }

  /** Boot sweep for worktrees whose session is gone (#158). */
  async sweepWorktrees(): Promise<WorktreeSweepResult | undefined> {
    return sweepWorktreesImpl(this);
  }

  async ensureMain(conversationId: ConversationId): Promise<SessionRecord> {
    return ensureMainImpl(this, conversationId);
  }

  async createWorkerConversation(
    tx: Tx,
    persona: string,
    model: SessionModelRef | null,
    owner?: TaskId,
    maxTurns?: number | null,
    readOnly?: boolean,
    cwd?: string,
  ): Promise<ConversationId> {
    return createWorkerConversationImpl(this, tx, persona, model, owner, maxTurns, readOnly, cwd);
  }

  async createChat(input: ChatSessionInput = {}): Promise<SessionRecord> {
    return createChatImpl(this, input);
  }

  async spawn(input: SpawnSessionInput): Promise<SessionRecord> {
    return spawnImpl(this, input);
  }

  async conversationFor(key: string): Promise<Conversation | undefined> {
    return conversationForImpl(this, key);
  }

  async updateState(
    key: string,
    patch: Partial<Pick<SessionRecord, "state" | "lastSummary" | "lastError" | "continuable">>,
  ): Promise<void> {
    return updateStateImpl(this, key, patch);
  }

  async steer(
    key: string,
    message: string,
    fromConversationId?: ConversationId,
  ): Promise<SessionActionResult> {
    return steerImpl(this, key, message, fromConversationId);
  }

  async continueSession(key: string): Promise<SessionContinueResult> {
    return continueSessionImpl(this, key);
  }

  async breakLease(reason = "force-released by operator"): Promise<{ released: string | null }> {
    return breakLeaseImpl(this, reason);
  }

  async leaseStatus(): Promise<{ holder: string | null; expiresAt: number }> {
    return leaseStatusImpl(this);
  }

  async ensureWarmWorker(): Promise<SessionRecord> {
    return ensureWarmWorkerImpl(this);
  }

  async spawnWarm(input: SpawnSessionInput): Promise<SessionRecord> {
    return spawnWarmImpl(this, input);
  }

  async maybeCompact(key: string, options: { force?: boolean } = {}): Promise<boolean> {
    return maybeCompactImpl(this, key, options);
  }

  async pruneSessions(options: { dryRun?: boolean } = {}): Promise<{
    plan: SessionPrunePlan;
    applied: boolean;
  }> {
    return pruneSessionsImpl(this, options);
  }

  async close(
    key: string,
    options: { reason?: string } = {},
    hooks: { afterRead?: () => void | Promise<void> } = {},
  ): Promise<SessionActionResult> {
    return closeImpl(this, key, options, hooks);
  }
}
