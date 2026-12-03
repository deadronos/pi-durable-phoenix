import type { Models } from "@earendil-works/pi-ai/models";
import type { Conversation, ConversationId, Harness, Storage } from "@earendil-works/pi-durable";
import type {
  AgentConfig,
  ConfigHealth,
  DeployReport,
  OpenCodeAuthSummary,
  PersonaManager,
  PhoenixConfigStore,
  RestartFlagPayload,
  ResolvedUserAccess,
  SessionPrunePlan,
  SessionRecord,
  SessionSupervisorConfig,
  ThinkingResolution,
  ToolExposure,
} from "@pi-phoenix/core";
import type { BackupEntry } from "@pi-phoenix/backups";
import type { ApprovalManager, ApprovalRequest, PendingApproval } from "../approvals.ts";
import { createControlUiProjection } from "../control-ui/projection.ts";
import type {
  ControlUiPromptRecord,
  ControlUiPromptRequest,
  ControlUiPromptResult,
} from "@pi-phoenix/core";
import type { CronManager } from "../cron.ts";
import type { HotZoneStatus } from "../hotzone.ts";
import type { McpManager, McpServerStatus } from "../mcp.ts";
import type { MemoryManager } from "@pi-phoenix/memory/storage";
import type { PluginLoadResult, PluginManager } from "../plugins.ts";
import type { ChatSessionInput, SessionContinueResult, SessionManager } from "../sessions.ts";
import type { SkillDraftSummary, SkillInvocation, SkillManager, SkillSummary } from "../skills.ts";
import type { PhoenixSessionsApi } from "../tools/sessions.ts";
import type { UsageSnapshot } from "./usage.ts";

/*
 * The runtime's public types (#122 criterion 3). They live here rather than in `runtime.ts` so the
 * composition root stays readable; `runtime.ts` re-exports every name, so importers are unaffected.
 */
export interface PhoenixRuntimeOptions {
  config: AgentConfig;
  storage?: Storage;
  models?: Models;
  onSwapRequested: (flag: RestartFlagPayload) => void;
  onProactiveMessage?: (text: string, id: string) => Promise<void>;
  /** Owner-channel mirror for a settled Shared Main browser prompt. */
  onControlUiSettled?: (record: ControlUiPromptRecord, answer: string) => Promise<void>;
  onStorageFailed?: () => void;
  onApprovalRequested?: (request: ApprovalRequest) => Promise<void>;
  /** Default token budget for subagents (null = unlimited). */
  defaultBudgetTokens?: number | null;
  /** Default USD budget for subagents (null = unlimited). */
  defaultUsdBudget?: number | null;
  now?: () => number;
}

export interface SessionPruneResult {
  plan: SessionPrunePlan;
  applied: boolean;
}

export interface PromptOptions {
  requestId?: string;
  whenBusy?: "followUp" | "steer" | "reject";
  conversationId?: ConversationId;
  onProgress?: (statusText: string) => void;
}

export interface PhoenixRuntime extends ReturnType<typeof createControlUiProjection> {
  readonly harness: Harness;
  readonly root: Conversation;
  readonly config: AgentConfig;
  readonly configStore: PhoenixConfigStore;
  /** Owner-channel sink for notices the agent must raise unprompted (config rejected, etc.). */
  setOwnerNotifier(fn: ((text: string) => Promise<void> | void) | undefined): void;
  configHealth(): ConfigHealth;
  /**
   * The credential this process actually hydrated at boot (#131), fingerprints only. `undefined`
   * when the config was hand-built without a resolution (tests) — re-resolving here would report
   * `source: "env"` for a key that came from a file, because boot hydration already copied it into
   * the environment (#140 P2-5).
   */
  openCodeAuthSummary(): OpenCodeAuthSummary | undefined;
  /** `400k of 1M (reserve 600k)` — the effective compaction trigger (#104). */
  compactionStatus(): string;
  readonly personaManager: PersonaManager;
  readonly memoryManager: MemoryManager;
  readonly cronManager: CronManager;
  readonly pluginManager: PluginManager;
  readonly mcpManager: McpManager;
  readonly skillManager: SkillManager;
  readonly approvalManager: ApprovalManager;
  reloadPlugins(): Promise<PluginLoadResult>;
  listPlugins(): PluginLoadResult;
  mcpStatus(): McpServerStatus[];
  reloadMcp(): Promise<McpServerStatus[]>;
  listSkills(): Promise<SkillSummary[]>;
  searchSkills(query: string, limit?: number): Promise<SkillSummary[]>;
  showSkill(name: string): Promise<string>;
  invokeSkill(name: string, parameters?: Record<string, unknown>): Promise<SkillInvocation>;
  listSkillDrafts(): Promise<SkillDraftSummary[]>;
  showSkillDraft(id: string): string;
  approveSkillDraft(id: string, name?: string): Promise<SkillSummary>;
  rejectSkillDraft(id: string): Promise<boolean>;
  setApprovalHandler(handler: (request: ApprovalRequest) => Promise<void>): void;
  resolveApproval(
    requestId: string,
    allow: boolean,
    decidedBy?: string,
    reason?: string,
  ): Promise<{ ok: boolean; status: string; summary?: string }>;
  listPendingApprovals(): PendingApproval[];
  getUsage(): Promise<UsageSnapshot>;
  /** Session rows, each annotated with `liveRun` when a run is in progress (#126). */
  sessions(): Promise<(SessionRecord & { liveRun?: boolean })[]>;
  /** The supervisor policy in force, hot-reloaded (#126). */
  supervisorConfig(): SessionSupervisorConfig;
  createChatSession(input?: ChatSessionInput): Promise<SessionRecord>;
  enqueueControlUiPrompt(request: ControlUiPromptRequest): Promise<ControlUiPromptResult>;
  spawnSubagent(input: {
    task: string;
    title?: string;
    slug?: string;
    persona?: string;
    budgetTokens?: number;
    usdBudget?: number;
    maxTurns?: number;
    /** Skips the staging write lease so several read-only workers run at once (#101). */
    readOnly?: boolean;
    /** Give the session its own git worktree and run it there (#158). */
    worktree?: boolean;
  }): Promise<SessionRecord>;
  spawnWarmSubagent(input: {
    task: string;
    budgetTokens?: number;
    usdBudget?: number;
    maxTurns?: number;
  }): Promise<SessionRecord>;
  leaseStatus(): Promise<{ holder: string | null; expiresAt: number }>;
  breakLease(reason?: string): Promise<{ released: string | null }>;
  steerSession(
    key: string,
    message: string,
    fromConversationId?: ConversationId,
  ): Promise<{ ok: boolean; error?: string }>;
  /**
   * Resume a session that stopped at its tool-round cap (#141). Refuses with a reason when the row is
   * not continuable, its task can still settle, a budget is exhausted, the lease is held or the
   * concurrency cap is reached.
   */
  continueSession(key: string): Promise<SessionContinueResult>;
  /**
   * The object handed to the session tools. Exposed because the tools reach the manager through
   * this proxy: a test that calls `steerSession` directly skips the hop where the caller's
   * conversation id was dropped — the bug the #130 re-review found.
   */
  sessionTools: PhoenixSessionsApi;
  closeSession(
    key: string,
    options?: { reason?: string },
    hooks?: { afterRead?: () => void | Promise<void> },
  ): Promise<{ ok: boolean; error?: string }>;
  pruneSessions(options?: { dryRun?: boolean }): Promise<SessionPruneResult>;
  /** Send a message from one session to another (#128). */
  sendSessionMessage(input: {
    fromConversationId: ConversationId;
    to: string;
    body: string;
    replyWithinMs?: number;
  }): ReturnType<SessionManager["sendMessage"]>;
  /** Read a session's inbox (#128). */
  readSessionInbox(input: {
    conversationId: ConversationId;
    since?: number;
    markRead?: boolean;
  }): ReturnType<SessionManager["readInbox"]>;
  /** Run one supervisor pass with an explicit clock (#126); used by tests and the timer. */
  supervisorTick(nowMs?: number): Promise<{ nudged: string[]; reclaimed: string[] }>;
  /** Mark sessions left busy by a previous process as interrupted (#126 boot sweep). */
  sweepOrphanedSessions(): Promise<{ swept: string[]; reports: number }>;
  /** Reclaim one wedged session: state, report, task abort and run abort in one pass (#126). */
  reclaimSession(key: string, nowMs: number, reason: string): Promise<boolean>;
  /** Activity bookkeeping for the session owning a conversation (#126). */
  noteSessionActivity(conversationId: ConversationId, delta?: 0 | 1 | -1): Promise<void>;
  thinking(): ThinkingResolution;
  toolExposure(): ToolExposure & {
    codemode: boolean;
    /** Every registered tool name (offered, deferred and removed), for the classification sweep. */
    names: string[];
  };
  toolUsage(): Promise<string | null>;
  decisionModelStatus(): Promise<string | undefined>;
  /** `{ soft, hard }` when the loop guard fired in this process, else null. */
  loopGuardStats(): { soft: number; hard: number } | null;
  hotZoneStatus(): HotZoneStatus;
  reloadHotZone(force?: boolean): Promise<HotZoneStatus>;
  createBackup(): Promise<BackupEntry>;
  backupStatus(): {
    sets: number;
    newestAt: string | null;
    ageHours: number | null;
    enabled: boolean;
  };
  listBackups(): BackupEntry[];
  deployReport(): Promise<DeployReport>;
  /** Queue a host rebuild request; the host broker still needs `--approve <id> <digest>` (#121). */
  requestRebuild(
    ref: string,
    reason?: string,
  ): Promise<{ id: string; ref: string; digest: string; path: string }>;
  resolveTelegramUser(userId: number): ResolvedUserAccess;
  conversationForUser(access: ResolvedUserAccess): Promise<Conversation>;
  setConversationPersona(conversationId: ConversationId, name: string): Promise<string>;
  getConversationPersona(conversationId: ConversationId): Promise<string>;
  prompt(content: string, options?: PromptOptions): Promise<string>;
  abort(conversationId?: ConversationId): Promise<void>;
  reset(handoff?: string, conversationId?: ConversationId): Promise<void>;
  compact(instructions?: string, conversationId?: ConversationId): Promise<string>;
  startHeartbeat(): void;
  stopHeartbeat(): void;
  handlePostBootNotices(): Promise<void>;
  close(): Promise<void>;
}
