import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
  type AgentChange,
  AssistantEntry,
  defineExtension,
  type Conversation,
  type EntryId,
  type ConversationId,
  type Extension,
  Harness,
  hook,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
  type Storage,
  type TaskId,
  ToolTask,
  type UsageState,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import {
  type AgentConfig,
  appendAuditEvent,
  type BackupEntry,
  describeThinking,
  resolveThinkingLevel,
  serialised,
  type ThinkingResolution,
  DEFAULT_SESSION_RETENTION,
  describeDecisionModel,
  buildDeployReport,
  type ConfigHealth,
  ConversationPersonaDoc,
  ConversationRoleDoc,
  ControlUiPromptDoc,
  type ControlUiPromptRecord,
  type ControlUiPromptRequest,
  pruneControlUiPrompts,
  type ControlUiPromptResult,
  createMemoryExtension,
  createBackupSetAsync,
  describeCompaction,
  resolveCompactionSettings,
  type DeployReport,
  getIpcPaths,
  getOrCreateUserConversationId,
  type OpenCodeAuthSummary,
  type HeartbeatPayload,
  listBackups,
  listBackupSets,
  MemoryManager,
  PersonaManager,
  type PhoenixBehaviorConfig,
  PhoenixConfigStore,
  type BackupSource,
  readJsonIfExists,
  redactText,
  type RebuildResult,
  removeFileIfExists,
  type ResolvedUserAccess,
  resolvePersonasDir,
  roleCwd,
  resolveUserAccess,
  type RestartFlagPayload,
  type RollbackNotice,
  sanitizePersonaName,
  type SwapSuccessNotice,
  type SessionPrunePlan,
  type SessionRecord,
  type SessionSupervisorConfig,
  SessionsDoc,
  textOf,
  thinkingOf,
  type UserRole,
  type WakeupNotice,
  writeJsonAtomic,
  writeRebuildRequest,
  describeLoopGuard,
  describeToolUsage,
  summarizeToolUsage,
  ToolUsageDoc,
  type ToolExposurePolicy,
  type ToolUsageState,
  type ToolExposure,
  withOriginMarker,
} from "@pi-phoenix/core";
import {
  ApprovalManager,
  type ApprovalRequest,
  ApprovalsDoc,
  createApprovalExtension,
  type PendingApproval,
} from "./approvals.ts";
import { createBootNoticeTask, importBootNotice, type BootNotice } from "./boot-notices.ts";
import { createCronExtension, CronManager, extractTextFromEntryRecord } from "./cron.ts";
import { createExecutionEnvironments } from "./execution-env.ts";
import { createControlUiChatTask } from "./control-ui-chat-task.ts";
import { createControlUiProjection, findPublicSession } from "./control-ui-projection.ts";
import { HotZone, type HotZoneStatus } from "./hotzone.ts";
import { createSessionActivityExtension, type SessionActivityApi } from "./session-activity.ts";
import { createBudgetGuard } from "./budget/guard.ts";
import { createDecisionService } from "./decision-model.ts";
import {
  type ChatSessionInput,
  createSubagentTask,
  type SessionContinueResult,
  SessionManager,
} from "./sessions.ts";
import type { PhoenixSessionsApi } from "./tools/sessions.ts";
import { McpManager, type McpServerStatus } from "./mcp.ts";
import { type PluginLoadResult, PluginManager } from "./plugins.ts";
import {
  createSkillsExtension,
  type SkillDraftSummary,
  SkillManager,
  type SkillInvocation,
  type SkillSummary,
} from "./skills.ts";
import { buildPhoenixRegistry, describeToolPolicy } from "./tools/index.ts";
import { createLoopGuardExtension } from "./loop-guard.ts";
import { guardedStep } from "./process-guard.ts";
import { createUntrustedExtension } from "./untrusted.ts";
import { originEntry, promptOrigin } from "./control-ui-provenance.ts";

/**
 * The built-in model catalog is static, but `builtinModels()` rebuilds it — every provider and every
 * model object — and it was called from `settings()`, `compactionStatus()` and the thinking resolver,
 * i.e. on each prompt and each status check (#117). One instance serves them all.
 */
let cachedBuiltinModels: Models | undefined;
function defaultModels(): Models {
  cachedBuiltinModels ??= builtinModels();
  return cachedBuiltinModels;
}

export interface UsageSnapshot {
  updatedAt: string;
  totals: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    costUsd: number;
  };
  models: UsageState["models"];
  tools: UsageState["tools"];
  activeTasks: number;
  decisionModel?: string;
}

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

function extractTextFromEntry(entry: { model?: readonly unknown[] } | undefined): string {
  const message = entry?.model?.[0] as { content?: readonly unknown[] } | undefined;
  return textOf(message);
}

const LIVE_OUTPUT_TAIL_LINES = 8;
const LIVE_OUTPUT_LINE_CHARS = 160;

/** Last lines of a tool's retained running output, newest last, with a drop marker. */
function formatToolOutputTail(
  output: string | undefined,
  droppedLines: number | undefined,
): string[] {
  if (output === undefined || output.trim() === "") return [];
  const lines = output.split(/\r?\n/).filter((line) => line.trim() !== "");
  const tail = lines
    .slice(-LIVE_OUTPUT_TAIL_LINES)
    .map((line) =>
      line.length > LIVE_OUTPUT_LINE_CHARS ? `${line.slice(0, LIVE_OUTPUT_LINE_CHARS)}…` : line,
    );
  const dropped = (droppedLines ?? 0) + Math.max(0, lines.length - tail.length);
  const prefixed = tail.map((line) => `  │ ${line}`);
  if (dropped > 0) prefixed.unshift(`  │ (+${String(dropped)} earlier lines)`);
  return prefixed;
}

export async function readConversationEntryText(
  harness: Harness,
  conversationId: ConversationId,
  entryId: EntryId,
): Promise<string> {
  const conversation = await harness.conversation(conversationId, BACKGROUND_CONTEXT);
  if (conversation === undefined) return "";
  const entry = await conversation.commit(
    (tx) => tx.entry(AssistantEntry, entryId),
    BACKGROUND_CONTEXT,
  );
  return extractTextFromEntry(entry);
}

export type ShowThinking = "off" | "live" | "final";

export function normalizeShowThinking(raw: string | undefined): ShowThinking {
  const value = raw?.trim().toLowerCase();
  return value === "live" || value === "final" ? value : "off";
}

/** Reasoning parts of an assistant message (the core helper skips redacted payloads). */
function extractThinking(message: { content?: readonly unknown[] } | undefined): string {
  return thinkingOf(message);
}

function thinkingTail(text: string, maxChars = 400): string {
  const collapsed = text.replaceAll(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `…${collapsed.slice(-maxChars)}`;
}

/** `· 5m 12s`, so a long turn is visibly long rather than apparently wedged. */
function elapsedSuffix(startedAt: number | undefined, now: number): string {
  if (startedAt === undefined || startedAt <= 0) return "";
  const seconds = Math.max(0, Math.round((now - startedAt) / 1000));
  if (seconds < 10) return "";
  const minutes = Math.floor(seconds / 60);
  return minutes >= 1
    ? ` · ${String(minutes)}m ${String(seconds % 60)}s`
    : ` · ${String(seconds)}s`;
}

export function formatLiveStatus(
  live: LiveState | undefined,
  options: { showThinking?: ShowThinking; startedAt?: number; now?: number } = {},
): string | undefined {
  if (!live?.run) {
    return undefined;
  }
  const turn = live.run.turns + 1;
  const elapsed = elapsedSuffix(options.startedAt, options.now ?? Date.now());
  if (live.compactions && live.compactions.length > 0) {
    return `⏳ Compacting conversation context (turn ${turn}${elapsed})...`;
  }
  if (live.tools && live.tools.length > 0) {
    const sleeping = live.tools.find((t) => t.status === "sleeping");
    if (sleeping) {
      return `🔐 Waiting for approval on ${sleeping.name} (turn ${turn}${elapsed})...`;
    }
    const running = live.tools.filter((t) => t.status === "running" || t.status === "waiting");
    if (running.length > 0) {
      const names = running.map((t) => t.name).join(", ");
      const header = `⏳ Running ${names} (turn ${turn}${elapsed})...`;
      // Surface the running tool's retained output tail so the wait is legible.
      const withOutput = running.find((t) => t.output !== undefined && t.output.trim() !== "");
      if (withOutput === undefined) return header;
      const tail = formatToolOutputTail(withOutput.output, withOutput.droppedLines);
      return `${header}\n  └ ${withOutput.name}\n${tail.join("\n")}`;
    }
  }
  if (live.generation?.retry) {
    return `⏳ Retrying model request (attempt ${live.generation.attempt}, turn ${turn}${elapsed})...`;
  }

  const base = `⏳ Thinking (turn ${turn}${elapsed})...`;
  if (options.showThinking !== "live") return base;
  const thinking = extractThinking(live.generation?.message as { content?: readonly unknown[] });
  if (thinking === "") return base;
  // Reasoning is redacted at the Telegram choke point; only a tail is shown.
  return `${base}\n  🧠 ${thinkingTail(thinking)}`;
}

function summarizeUsage(usage: UsageState, activeTasks: number): UsageSnapshot {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let totalTokens = 0;
  let costUsd = 0;

  const accumulate = (
    bucket: Record<
      string,
      {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
        totalTokens?: number;
        cost?: { total?: number };
      }
    >,
  ) => {
    for (const entry of Object.values(bucket)) {
      input += entry.input ?? 0;
      output += entry.output ?? 0;
      cacheRead += entry.cacheRead ?? 0;
      cacheWrite += entry.cacheWrite ?? 0;
      totalTokens += entry.totalTokens ?? 0;
      costUsd += entry.cost?.total ?? 0;
    }
  };
  accumulate(usage.models);
  accumulate(usage.tools);

  return {
    updatedAt: new Date().toISOString(),
    totals: { input, output, cacheRead, cacheWrite, totalTokens, costUsd },
    models: usage.models,
    tools: usage.tools,
    activeTasks,
  };
}

function buildConversationAgentChange(
  behavior: PhoenixBehaviorConfig,
  cwd: string,
  role: UserRole,
  userMaxTurns?: number,
): AgentChange {
  const effectiveMaxTurns =
    userMaxTurns ?? behavior.harness.maxTurns ?? (role === "guest" ? 5 : null);

  return {
    model: { provider: behavior.model.provider, modelId: behavior.model.modelId },
    thinkingLevel: behavior.model.thinkingLevel ?? null,
    cwd,
    maxTurns: effectiveMaxTurns,
  };
}

export async function createPhoenixRuntime(
  options: PhoenixRuntimeOptions,
): Promise<PhoenixRuntime> {
  const { config } = options;
  const ipc = getIpcPaths(config.dataDir);
  const execution = createExecutionEnvironments({ defaultCwd: config.stagingDir });
  mkdirSync(config.dataDir, { recursive: true });

  let ownerNotifier: ((text: string) => Promise<void> | void) | undefined;
  let lastConfigRejection = "";
  const configStore = new PhoenixConfigStore(config, {
    onRejected: ({ errors, effective }) => {
      // Dedupe by signature: a broken file is re-read on every mtime change, and nobody wants the
      // same four errors every time an editor saves.
      const signature = `${effective}|${errors.join("|")}`;
      if (signature === lastConfigRejection) return;
      lastConfigRejection = signature;
      appendAuditEvent(join(config.dataDir, "deploy-history.jsonl"), {
        timestamp: new Date().toISOString(),
        type: "error",
        slot: config.slot,
        generation: config.generation,
        summary: `Invalid phoenix.config.json (${effective === "defaults" ? "running on built-in defaults" : "keeping last valid values"}): ${errors.slice(0, 3).join("; ")}`,
        details: { errors, effective },
      });
      void ownerNotifier?.(
        [
          "⚠️ phoenix.config.json is invalid — the edit was not applied.",
          ...errors.slice(0, 5).map((error) => `• ${error}`),
          "",
          effective === "defaults"
            ? "Running on built-in defaults (model, personas, roles and tools reverted)."
            : "Still running the last valid configuration.",
          "Fix the file and it reloads automatically; /status shows the current state.",
        ].join("\n"),
      );
    },
  });
  const initialBehavior = configStore.get();
  const personaManager = new PersonaManager(resolvePersonasDir(initialBehavior, config));
  const memoryDir = config.workspaceDir
    ? join(config.workspaceDir, "memory")
    : join(config.dataDir, "memory");
  const memoryManager = new MemoryManager({
    dataDir: config.dataDir,
    memoryDir,
    getLongTermMemoryPath: () => {
      const activePersona = configStore.get().personas.defaultPersona;
      return join(personaManager.getPersonasDir(), sanitizePersonaName(activePersona), "MEMORY.md");
    },
  });

  const proactiveHandler: (text: string, id: string) => Promise<void> =
    options.onProactiveMessage ??
    (async (text) => {
      console.log(`[pi-phoenix] Proactive message:\n${text}`);
    });

  let cronManager!: CronManager;
  let harness!: Harness;
  const budgetGuard = createBudgetGuard({
    harness: () => harness,
    settings: () => configStore.get().budget,
    now: options.now ?? Date.now,
    auditPath: join(config.dataDir, "deploy-history.jsonl"),
    // #158: per-session checkouts, rooted in the writable workspace and outside the clone so a
    // worktree never shows up in the shared checkout's `git status`.
    ...(config.workspaceDir === undefined
      ? {}
      : {
          worktrees: {
            rootDir: join(config.workspaceDir, "worktrees"),
            workspaceDir: config.workspaceDir,
          },
        }),
    telegram: proactiveHandler,
  });
  const approvalManager = new ApprovalManager(() => harness, options.now);
  if (options.onApprovalRequested) {
    approvalManager.setHandler(options.onApprovalRequested);
  }
  const approvalExt = createApprovalExtension(configStore, approvalManager);

  const decisionService = createDecisionService(
    () => configStore.get().decisionModel,
    (id) => pluginManager.decisionProvider(id),
  );
  const decisionModelStatus = async () => {
    const status = await decisionService.status();
    return status === undefined ? undefined : describeDecisionModel(status);
  };
  const cronBundle = createCronExtension(
    {
      configStore,
      personaManager,
      stagingDir: config.stagingDir,
      readAssistantText: async (convId, entryId, context) => {
        const conv = await harness.conversation(convId, context);
        if (conv === undefined) return "";
        const page = await conv.entries(
          { minEntryId: entryId, maxEntryId: entryId },
          1,
          undefined,
          context,
        );
        return extractTextFromEntryRecord(page.items[0]);
      },
      onProactiveMessage: proactiveHandler,
      heartbeatDecision: async (checklist) => {
        if (checklist.length > 4000) return "run";
        const decision = await decisionService.decide({
          task: "cron.gate",
          choices: ["run", "skip"],
          fallback: "run",
          context: { checklist },
        });
        return decision.choice;
      },
    },
    () => cronManager,
  );
  const bootNoticeTask = createBootNoticeTask(proactiveHandler, (entryId) =>
    readConversationEntryText(harness, ROOT_CONVERSATION_ID, entryId),
  );
  const memoryExt = createMemoryExtension(memoryManager);
  const toolSearchExt = createToolSearchExtension();
  let skillManager: SkillManager | undefined;
  const getSkillManager = () => {
    if (skillManager === undefined) throw new Error("Skills are not ready yet.");
    return skillManager;
  };
  // Tool-call counters (#66): memory only, flushed by the heartbeat pass. A commit per tool call
  // would add durable writes to every single call, which is not worth a diagnostic metric.
  const toolCounters: ToolUsageState = { calls: {}, nested: {}, updatedAt: 0 };
  const loopGuard = createLoopGuardExtension(configStore);
  const untrusted = createUntrustedExtension(configStore);

  const toolUsageExtension = defineExtension({
    name: "phoenix-tool-usage",
    hooks: [
      hook(ToolTask, {
        beforeTool: (call) => {
          const bucket = call.parent === undefined ? toolCounters.calls : toolCounters.nested;
          bucket[call.name] = (bucket[call.name] ?? 0) + 1;
          toolCounters.updatedAt = Date.now();
          return undefined;
        },
      }),
    ],
  });

  const skillsExtension = createSkillsExtension(getSkillManager);
  // Session liveness (#126): bound to the SessionManager once it exists, like `sessionsProxy`.
  let sessionActivityRef: SessionActivityApi | undefined;
  const sessionActivityExtension = createSessionActivityExtension({
    api: () => sessionActivityRef,
  });

  let codemodeSandbox: CodemodeSandbox | undefined;
  const extraExtensions: Extension[] = [
    cronBundle.extension,
    budgetGuard.extension,
    defineExtension({ name: "phoenix-boot-notices", tasks: [bootNoticeTask] }),
    memoryExt,
    skillsExtension,
    toolUsageExtension,
    loopGuard.extension,
    untrusted.extension,
    toolSearchExt,
    approvalExt,
    sessionActivityExtension,
  ];
  if (initialBehavior.codemode?.enabled) {
    const mb = initialBehavior.codemode.memoryLimitMb ?? 256;
    codemodeSandbox = new CodemodeSandbox({ memoryLimitBytes: mb * 1024 * 1024 });
    extraExtensions.push(createCodemodeExtension({ sandbox: codemodeSandbox }));
  }

  const storage = options.storage ?? (await openNodeSqliteStorage(ipc.sqlitePath));
  const models = options.models ?? defaultModels();
  // The registry (and therefore the tool surface) is built before the harness exists,
  // so session tools talk to a proxy that is bound once the SessionManager is created.
  let sessionManagerRef: SessionManager | undefined;
  const sessionsProxy: PhoenixSessionsApi = {
    list: async () => (sessionManagerRef === undefined ? [] : sessionManagerRef.list()),
    spawn: async (input) => {
      if (sessionManagerRef === undefined) throw new Error("Sessions are not ready yet.");
      return sessionManagerRef.spawn(input);
    },
    spawnWarm: async (input) => {
      if (sessionManagerRef === undefined) throw new Error("Sessions are not ready yet.");
      return sessionManagerRef.spawnWarm(input);
    },
    breakLease: async (reason) =>
      sessionManagerRef === undefined ? { released: null } : sessionManagerRef.breakLease(reason),
    leaseStatus: async () =>
      sessionManagerRef === undefined
        ? { holder: null, expiresAt: 0 }
        : sessionManagerRef.leaseStatus(),
    pruneSessions: async (pruneOptions) =>
      sessionManagerRef === undefined
        ? { plan: { archive: [], delete: [], protected: [] }, applied: false }
        : sessionManagerRef.pruneSessions(pruneOptions),
    // The caller's conversation must survive this hop: dropping it made every steer look like an
    // owner turn, which is the forgery the #128 review found (#130 re-review).
    steer: async (key, message, fromConversationId) =>
      sessionManagerRef === undefined
        ? { ok: false, error: "Sessions are not ready yet." }
        : sessionManagerRef.steer(key, message, fromConversationId),
    continue: async (key) =>
      sessionManagerRef === undefined
        ? { ok: false, error: "Sessions are not ready yet." }
        : sessionManagerRef.continueSession(key),
    sendMessage: async (input) =>
      sessionManagerRef === undefined
        ? { ok: false, error: "Sessions are not ready yet." }
        : sessionManagerRef.sendMessage(input),
    readInbox: async (input) =>
      sessionManagerRef === undefined
        ? { key: null, messages: [] }
        : sessionManagerRef.readInbox(input),
    close: async (key, closeOptions) =>
      sessionManagerRef === undefined
        ? { ok: false, error: "Sessions are not ready yet." }
        : sessionManagerRef.close(key, closeOptions),
  };
  // Tool exposure policy (#64): compiled into `deferred`/removal flags once, at registry build.
  // Editing `tools.defer`/`tools.without` therefore takes effect on the next boot, not on reload.
  const toolPolicy = (): ToolExposurePolicy => {
    const tools = configStore.get().tools;
    return { defer: tools.defer ?? [], without: tools.without ?? [] };
  };
  const registry = buildPhoenixRegistry(
    {
      slot: config.slot,
      generation: config.generation,
      liveDir: config.liveDir,
      stagingDir: config.stagingDir,
      workspaceDir: config.workspaceDir,
      brokerDir: config.brokerDir,
      dataDir: config.dataDir,
      configStore,
      personaManager,
      hotZoneStatus: () => hotZone.status(),
      sessions: sessionsProxy,
      onSwapRequested: options.onSwapRequested,
    },
    extraExtensions,
    toolPolicy(),
  );

  const defaultPluginsDir = config.workspaceDir
    ? join(config.workspaceDir, "plugins")
    : join(config.dataDir, "plugins");
  const pluginManager = new PluginManager({
    registry,
    configStore,
    defaultPluginsDir,
  });
  await pluginManager.reload();

  // Slot-local hot zone: agent-authored tool modules reload in place, no swap needed.
  const hotZone = new HotZone({
    registry,
    hotDir: join(config.liveDir, "packages", "agent", "src", "hot"),
  });
  await hotZone.reload();

  const mcpManager = new McpManager(registry, configStore);
  await mcpManager.reload();

  harness = await Harness.open(
    storage,
    {
      models,
      registry,
      now: options.now,
      settings: () => {
        const b = configStore.get();
        const model = (options.models ?? defaultModels()).getModel(
          b.model.provider,
          b.model.modelId,
        );
        const compaction = resolveCompactionSettings(
          b.harness.compaction,
          model?.contextWindow ?? 0,
        );
        return {
          steeringMode: b.harness.steeringMode,
          followUpMode: b.harness.followUpMode,
          afterFailedRun: "continue",
          retry: b.harness.retry,
          compaction: compaction.settings,
        };
      },
      env: execution.resolve,
      conversationCreated: async (tx, conversation) => {
        // Propagate parent conversation role & persona into subagents and forks
        const parentId = conversation.owner?.conversationId ?? conversation.parent?.conversationId;
        if (parentId !== undefined) {
          const parentRole = await tx.doc(ConversationRoleDoc, parentId);
          const childRole = await tx.doc(ConversationRoleDoc, conversation.id);
          childRole.role = parentRole.role;
          childRole.userId = parentRole.userId;

          const parentPersona = await tx.doc(ConversationPersonaDoc, parentId);
          const childPersona = await tx.doc(ConversationPersonaDoc, conversation.id);
          childPersona.name = parentPersona.name;
        }
      },
      onReport: (report) => {
        console.error("[pi-phoenix] harness report:", report.kind, report.error);
        if (report.kind === "storage_failed" && options.onStorageFailed !== undefined) {
          queueMicrotask(options.onStorageFailed);
        }
      },
    },
    BACKGROUND_CONTEXT,
  );
  skillManager = new SkillManager({
    harness,
    skillsDir: config.workspaceDir
      ? join(config.workspaceDir, "skills")
      : join(config.dataDir, "skills"),
    now: options.now,
  });

  const subagentTask = createSubagentTask({
    readAssistantText: (conversationId, entryId) =>
      readConversationEntryText(harness!, conversationId, entryId),
    defaultBudgetTokens: options.defaultBudgetTokens ?? null,
    defaultUsdBudget: options.defaultUsdBudget ?? null,
    afterSettled: async (key) => {
      if (sessionManagerRef === undefined) return;
      await sessionManagerRef.maybeCompact(key);
      // Keeps a worktree when the row can still be resumed, or when it holds uncommitted work (#158).
      await sessionManagerRef.releaseWorktree(key).catch((error: unknown) => {
        console.error("[pi-phoenix] Worktree release failed:", error);
      });
    },
  });
  registry.install(defineExtension({ name: "phoenix-subagent", tasks: [subagentTask] }));
  const controlUiChatTask = createControlUiChatTask({
    readAssistantText: (conversationId, entryId) =>
      readConversationEntryText(harness!, conversationId, entryId),
    ...(options.onControlUiSettled === undefined ? {} : { onSettled: options.onControlUiSettled }),
  });
  registry.install(
    defineExtension({ name: "phoenix-control-ui-chat", tasks: [controlUiChatTask] }),
  );
  const sessionManager = new SessionManager({
    harness,
    registry,
    subagentTask,
    defaultPersona: initialBehavior.personas.defaultPersona,
    ownerUserId: config.allowedTelegramUserId,
    defaultModel: {
      provider: initialBehavior.model.provider,
      modelId: initialBehavior.model.modelId,
    },
    stagingDir: config.stagingDir,
    ...(options.now === undefined ? {} : { now: options.now }),
    supervisor: () => configStore.get().sessions?.supervisor,
    defaultBudgetTokens: options.defaultBudgetTokens ?? null,
    defaultUsdBudget: options.defaultUsdBudget ?? null,
    auditPath: join(config.dataDir, "deploy-history.jsonl"),
    // #158: per-session checkouts, rooted in the writable workspace and outside the clone so a
    // worktree never shows up in the shared checkout's `git status`.
    ...(config.workspaceDir === undefined
      ? {}
      : {
          worktrees: {
            rootDir: join(config.workspaceDir, "worktrees"),
            workspaceDir: config.workspaceDir,
          },
        }),
    retention: () => {
      const retention = configStore.get().sessions?.retention;
      if (retention === undefined) return DEFAULT_SESSION_RETENTION;
      return {
        archiveAfterDays: retention.archiveAfterDays,
        deleteAfterDays: retention.deleteAfterDays,
        maxSessions: retention.maxSessions,
        keep: retention.keep ?? DEFAULT_SESSION_RETENTION.keep,
      };
    },
  });
  sessionManagerRef = sessionManager;
  sessionActivityRef = {
    noteTool: async (conversationId, delta, uncertainTool) =>
      sessionManager.noteActivity(conversationId, delta, uncertainTool),
    noteMessage: async (conversationId) => sessionManager.noteActivity(conversationId),
  };
  const root = await harness.root(BACKGROUND_CONTEXT, {
    agent: buildConversationAgentChange(initialBehavior, config.stagingDir, "owner"),
  });

  await root.configure(
    buildConversationAgentChange(initialBehavior, config.stagingDir, "owner"),
    BACKGROUND_CONTEXT,
  );

  await harness.commit(async (tx) => {
    const roleDoc = await tx.doc(ConversationRoleDoc, ROOT_CONVERSATION_ID);
    roleDoc.role = "owner";
    roleDoc.userId = config.allowedTelegramUserId;

    const personaDoc = await tx.doc(ConversationPersonaDoc, ROOT_CONVERSATION_ID);
    if (!personaDoc.name) {
      personaDoc.name = initialBehavior.personas.defaultPersona;
    }
  }, BACKGROUND_CONTEXT);

  await sessionManager.ensureMain(ROOT_CONVERSATION_ID);
  await sessionManager.normalizePhases();
  // #126: anything still busy belongs to a process that is gone — say so before it is forgotten.
  await sessionManager.sweepOrphanedSessions().catch((error: unknown) => {
    console.error("[pi-phoenix] Session boot sweep failed:", error);
  });
  // #158: an orphaned worktree is a silent disk-filler; reclaim what is clean, report what is not.
  await sessionManager.sweepWorktrees().catch((error: unknown) => {
    console.error("[pi-phoenix] Worktree boot sweep failed:", error);
  });
  await sessionManager.recoverReports();
  // Retention runs at boot (idempotent, non-fatal) so the store cannot grow unbounded.
  const pruneResult = await sessionManager.pruneSessions().catch(() => undefined);
  if (
    pruneResult !== undefined &&
    pruneResult.plan.archive.length + pruneResult.plan.delete.length > 0
  ) {
    console.log(
      `[pi-phoenix] Session retention: archived ${String(pruneResult.plan.archive.length)}, deleted ${String(pruneResult.plan.delete.length)}.`,
    );
  }

  cronManager = new CronManager(harness, cronBundle.cronTask);
  // Materialize the approvals document at boot: `observeDoc()` cannot watch a document that does
  // not exist yet, and the Control UI streams its pending approvals (#112).
  await harness.commit(async (tx) => {
    await tx.doc(ApprovalsDoc);
  }, BACKGROUND_CONTEXT);
  await approvalManager.start();
  await budgetGuard.ensure();
  harness.resume();
  await cronManager.syncHeartbeatJob(initialBehavior.heartbeat, BACKGROUND_CONTEXT);

  const backupsDir = resolve(config.dataDir, "../backups");
  const auditPath = join(config.dataDir, "deploy-history.jsonl");
  const usageSnapshotPath = join(config.dataDir, "usage-snapshot.json");

  let heartbeatTimer: NodeJS.Timeout | undefined;
  let backupTimer: NodeJS.Timeout | undefined;
  let supervisorTimer: NodeJS.Timeout | undefined;

  const getUsage = async (): Promise<UsageSnapshot> => {
    const [usage, inspection] = await Promise.all([
      harness.usage(BACKGROUND_CONTEXT),
      harness.inspect(BACKGROUND_CONTEXT),
    ]);
    return summarizeUsage(usage, inspection.tasks.length);
  };

  const flushPendingToolUsage = async (): Promise<void> => {
    if (toolCounters.updatedAt === 0) return;
    // #113: the counters in memory are *deltas since the last flush*. Overwriting the doc with them
    // erased every persisted count on restart (one `read` after a boot reset 412 to 1).
    const pending = {
      calls: { ...toolCounters.calls },
      nested: { ...toolCounters.nested },
      updatedAt: toolCounters.updatedAt,
    };
    await harness.commit(async (tx) => {
      const doc = await tx.doc(ToolUsageDoc);
      for (const [name, count] of Object.entries(pending.calls)) {
        doc.calls[name] = (doc.calls[name] ?? 0) + count;
      }
      for (const [name, count] of Object.entries(pending.nested)) {
        doc.nested[name] = (doc.nested[name] ?? 0) + count;
      }
      const guardStats = loopGuard.stats();
      if (guardStats !== null) doc.guards = guardStats;
      doc.updatedAt = pending.updatedAt;
    }, BACKGROUND_CONTEXT);
    // Only now drop what was written: a tool call that landed during the commit stays pending, and a
    // failed commit leaves everything pending for the next pass instead of losing it.
    for (const [name, count] of Object.entries(pending.calls)) {
      const left = (toolCounters.calls[name] ?? 0) - count;
      if (left > 0) toolCounters.calls[name] = left;
      else delete toolCounters.calls[name];
    }
    for (const [name, count] of Object.entries(pending.nested)) {
      const left = (toolCounters.nested[name] ?? 0) - count;
      if (left > 0) toolCounters.nested[name] = left;
      else delete toolCounters.nested[name];
    }
    toolCounters.updatedAt =
      Object.keys(toolCounters.calls).length + Object.keys(toolCounters.nested).length === 0
        ? 0
        : Date.now();
  };
  // One flush at a time (#113 review): the 60 s pass and `close()` can overlap, and both would
  // snapshot the same pending delta before either committed — the subtraction then removed a counter
  // that had already been written, inflating a lifetime total whose only job is being trustworthy.
  // The close path queues behind a running pass instead of skipping it, so nothing that landed in the
  // meantime is dropped.
  const flushToolUsage = serialised(flushPendingToolUsage);

  const writeUsageSnapshot = async (): Promise<void> => {
    try {
      const snap = await getUsage();
      const decisionModel = await decisionModelStatus();
      writeJsonAtomic(
        usageSnapshotPath,
        decisionModel === undefined ? snap : { ...snap, decisionModel },
      );
    } catch {
      // Non-fatal: snapshot is best-effort for Watchdog Dashboard
    }
  };

  // A backup of agent.sqlite alone is not a restore: memory.sqlite, telegram.sqlite and the config
  // are written against it. One stamp per set keeps them coherent (#57).
  const backupSources = (): BackupSource[] => [
    { label: "agent", path: ipc.sqlitePath, kind: "sqlite" },
    { label: "memory", path: join(config.dataDir, "memory.sqlite"), kind: "sqlite" },
    { label: "telegram", path: join(config.dataDir, "telegram.sqlite"), kind: "sqlite" },
    { label: "config", path: join(config.dataDir, "phoenix.config.json"), kind: "file" },
  ];

  const createBackupNow = async (): Promise<BackupEntry> => {
    const behavior = configStore.get();
    // #116: the copy, its `PRAGMA integrity_check` and retention all run in a worker thread. On this
    // instance `agent.sqlite` is ~43 MB, so the synchronous version blocked timers, the heartbeat
    // and every HTTP handler for the duration of a VACUUM INTO plus an integrity check.
    const { set } = await createBackupSetAsync(backupSources(), backupsDir, {
      retainCount: behavior.backups.retainCount,
    });
    const totalBytes = set.files.reduce((sum, file) => sum + file.sizeBytes, 0);
    appendAuditEvent(auditPath, {
      timestamp: new Date().toISOString(),
      type: "backup",
      slot: config.slot,
      generation: config.generation,
      summary: `Created backup set ${set.stamp}: ${String(set.files.length)} file(s), ${Math.round(totalBytes / 1024)} KiB`,
      details: { stamp: set.stamp, files: set.files.map((file) => file.name), totalBytes },
    });
    const primary = set.files.find((file) => file.name.startsWith("agent-")) ?? set.files[0];
    if (primary === undefined) {
      throw new Error("Backup set contained no files.");
    }
    return primary;
  };

  // A copy set can take longer than the 60 s tick, and the gate below reads the sets *on disk* — a
  // set only appears there when the worker has finished (#116). Without this flag a slow volume
  // starts a second worker under a new stamp: two concurrent `VACUUM INTO`s and two retention passes.
  let backupInFlight = false;

  const maybeRunScheduledBackup = async (): Promise<void> => {
    if (backupInFlight) return;
    // Section defaults are merged at config load (#57), so `enabled` is present and defaults to true.
    const cfg = configStore.get().backups;
    if (!cfg.enabled || !existsSync(ipc.sqlitePath)) {
      return;
    }
    const existing = listBackupSets(backupsDir);
    const intervalMs = cfg.intervalHours * 3_600_000;
    const latestMs = existing[0] ? Date.parse(existing[0].createdAt) : 0;
    if (Date.now() - latestMs >= intervalMs) {
      backupInFlight = true;
      try {
        await createBackupNow();
      } finally {
        backupInFlight = false;
      }
    }
  };

  const writeHeartbeat = () => {
    const payload: HeartbeatPayload = {
      pid: process.pid,
      slot: config.slot,
      generation: config.generation,
      ts: Date.now(),
      status: "ready",
    };
    writeJsonAtomic(ipc.heartbeatPath, payload);
  };

  const stopHeartbeat = () => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    if (backupTimer !== undefined) {
      clearInterval(backupTimer);
      backupTimer = undefined;
    }
    if (supervisorTimer !== undefined) {
      clearInterval(supervisorTimer);
      supervisorTimer = undefined;
    }
  };

  const resolveConversation = async (conversationId?: ConversationId): Promise<Conversation> => {
    if (conversationId === undefined || conversationId === ROOT_CONVERSATION_ID) {
      return root;
    }
    return (await harness.conversation(conversationId, BACKGROUND_CONTEXT)) ?? root;
  };

  const resolveModelThinking = (behavior: PhoenixBehaviorConfig): ThinkingResolution => {
    const provider = behavior.model.provider;
    const modelId = behavior.model.modelId;
    const model = (options.models ?? defaultModels()).getModel(provider, modelId);
    const supported =
      model === undefined
        ? []
        : (getSupportedThinkingLevels(model) as ThinkingResolution["supported"]);
    return resolveThinkingLevel(behavior.model.thinkingLevel, supported);
  };

  /**
   * The cwd a conversation runs in: its own worktree when it has one (#158), else the role default.
   *
   * This runs before *every* turn, so a worktree recorded at spawn would otherwise be silently
   * reverted to the staging slot by the next `configure` — the model would be told one directory and
   * the shell would run in another.
   */
  const conversationCwd = async (
    conversationId: ConversationId,
    role: UserRole,
  ): Promise<string> => {
    const base = roleCwd(role, config);
    // Not gated on the role: a *worker* conversation is stored with the `owner` role, so an
    // owner-only check would silently revert its worktree to the staging slot on the next turn.
    const sessions = await harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT).catch(() => undefined);
    const record = Object.values(sessions?.sessions ?? {}).find(
      (entry) => entry.conversationId === conversationId && entry.worktreePath !== undefined,
    );
    return record?.worktreePath ?? base;
  };

  /**
   * Everything a turn needs from the hot-reloaded config before it is admitted: the hot-zone
   * mtime scan, the persona dir, the heartbeat cron job and this conversation's agent change.
   * `runtime.prompt()` and `enqueueControlUiPrompt()` share it so a browser turn is configured
   * exactly like a Telegram turn (#112).
   */
  const prepareConversation = async (
    target: Conversation,
  ): Promise<{ behavior: PhoenixBehaviorConfig; role: UserRole }> => {
    // Hot-zone check before every turn: mtime scan only, so an edited tool module is
    // live on this turn. Never fatal — a broken module keeps the previous version.
    await hotZone.reload().catch(() => undefined);
    const behavior = configStore.get();
    personaManager.setPersonasDir(resolvePersonasDir(behavior, config));
    await cronManager.syncHeartbeatJob(behavior.heartbeat, BACKGROUND_CONTEXT);

    // Sync model/thinkingLevel/maxTurns dynamically from hot-reloaded phoenix.config.json
    const roleSnap = await harness.snapshot(ConversationRoleDoc, target.id, BACKGROUND_CONTEXT);
    const role = roleSnap?.role ?? (target.id === ROOT_CONVERSATION_ID ? "owner" : "guest");
    const userRule =
      roleSnap?.userId !== undefined ? behavior.roles.users[String(roleSnap.userId)] : undefined;
    const convCwd = await conversationCwd(target.id, role);
    await target.configure(
      buildConversationAgentChange(behavior, convCwd, role, userRule?.maxTurns),
      BACKGROUND_CONTEXT,
    );
    return { behavior, role };
  };

  const prompt = async (content: string, promptOptions?: PromptOptions): Promise<string> => {
    const target = await resolveConversation(promptOptions?.conversationId);
    const skills = getSkillManager();
    const { behavior, role } = await prepareConversation(target);
    if (role === "owner") {
      const refusal = await budgetGuard.refusal();
      if (refusal !== undefined) {
        const requestId = promptOptions?.requestId;
        const canProceed = await target.commit(async (tx) => {
          if (
            requestId !== undefined &&
            (await tx.submissionByRequest(target.id, requestId)) !== undefined
          )
            return true;
          return (
            promptOptions?.whenBusy === "steer" &&
            (await tx.doc(LiveDoc, target.id)).run !== undefined
          );
        }, BACKGROUND_CONTEXT);
        if (!canProceed) throw new Error(refusal);
      }
    }

    // Report (and apply) the level the selected model actually supports, instead of letting a
    // provider silently ignore an unsupported one.
    const thinkingInfo = resolveModelThinking(behavior);
    if (thinkingInfo.clamped) {
      console.warn(
        `[pi-phoenix] Thinking level: ${describeThinking(thinkingInfo)} — using ${thinkingInfo.effective}.`,
      );
    }

    let stopProgressWatch: (() => void) | undefined;
    if (promptOptions?.onProgress) {
      let lastStatus = "";
      const turnStartedAt = Date.now();
      const emitStatus = (live: LiveState | undefined) => {
        const text = formatLiveStatus(live, {
          showThinking: normalizeShowThinking(configStore.get().telegram?.showThinking),
          startedAt: turnStartedAt,
        });
        if (text && text !== lastStatus) {
          lastStatus = text;
          promptOptions.onProgress?.(text);
        }
      };
      try {
        const observation = await harness.observeConversation(
          target.id,
          {
            advance: (call) => {
              if (call.kind === "value") {
                emitStatus(call.value.docs["pi.live"] as LiveState | undefined);
              }
            },
            end: () => undefined,
          },
          BACKGROUND_CONTEXT,
          { min: 1, max: 2 },
        );
        emitStatus(observation.value.docs["pi.live"] as LiveState | undefined);
        stopProgressWatch = () => observation.detach();
      } catch {
        // Progress observation is optional UX; never fail the prompt
      }
    }

    try {
      // #76: mark where the turn came from. The channel is inferred from the request-id convention
      // the channels already use; the role comes from this conversation's role doc.
      const origin = promptOrigin(promptOptions?.requestId, role);
      const submission = await target.submit(
        {
          type: "input",
          content: withOriginMarker(content, origin),
          requestId: promptOptions?.requestId,
          entry: originEntry(origin),
          whenBusy: promptOptions?.whenBusy ?? "followUp",
        },
        BACKGROUND_CONTEXT,
      );
      const settled = await submission.wait(BACKGROUND_CONTEXT);
      void writeUsageSnapshot();
      if (settled.status === "done" && settled.type === "input") {
        if (settled.answer === undefined) {
          return "(Completed with no text response.)";
        }
        const answer = await target.commit(
          (tx) => tx.entry(AssistantEntry, settled.answer!),
          BACKGROUND_CONTEXT,
        );
        const text = extractTextFromEntry(answer) || "(Completed with no text response.)";
        let captureOffer = "";
        if (role === "owner") {
          const draft = await skills
            .finishCapture(target.id, settled.entry, settled.answer, text, BACKGROUND_CONTEXT)
            .catch((error: unknown) => {
              console.error(
                "[pi-phoenix] Skill capture failed:",
                redactText(error instanceof Error ? error.message : String(error)),
              );
              return undefined;
            });
          if (draft !== undefined) {
            captureOffer = `\n\n🧩 Drafted a reusable workflow as \`${draft.id}\`. Review it with \`/skill show-draft ${draft.id}\`, then approve with \`/skill approve ${draft.id}\`.`;
          }
        }
        if (normalizeShowThinking(configStore.get().telegram?.showThinking) === "final") {
          // #113: `answer` is the *entry*; its reasoning lives in `model[0]`, the assistant message.
          // Reading `answer.content` always produced "", so `showThinking: "final"` never showed it.
          const thinking = extractThinking(
            answer?.model?.[0] as { content?: readonly unknown[] } | undefined,
          );
          if (thinking !== "") {
            return `${text}${captureOffer}\n\n🧠 Reasoning\n${thinking}`;
          }
        }
        return `${text}${captureOffer}`;
      }
      const reason = "reason" in settled ? settled.reason : "unknown";
      const detail = "detail" in settled && settled.detail ? `: ${settled.detail}` : "";
      return `Run ended without an answer (${reason}${detail}).`;
    } finally {
      stopProgressWatch?.();
    }
  };

  return {
    ...createControlUiProjection(harness, sessionManager),
    harness,
    root,
    config,
    configStore,
    personaManager,
    memoryManager,
    cronManager,
    pluginManager,
    mcpManager,
    skillManager: getSkillManager(),
    approvalManager,

    reloadPlugins() {
      return pluginManager.reload();
    },

    listPlugins() {
      return pluginManager.status();
    },

    mcpStatus() {
      return mcpManager.status();
    },

    reloadMcp() {
      return mcpManager.reload();
    },

    listSkills() {
      return getSkillManager().list(BACKGROUND_CONTEXT);
    },

    searchSkills(query, limit = 8) {
      return getSkillManager().search(query, limit, BACKGROUND_CONTEXT);
    },

    async showSkill(name) {
      return (await getSkillManager().show(name, BACKGROUND_CONTEXT)).content;
    },

    invokeSkill(name, parameters = {}) {
      return getSkillManager().invoke(name, parameters, BACKGROUND_CONTEXT);
    },

    listSkillDrafts() {
      return getSkillManager().listDrafts(BACKGROUND_CONTEXT);
    },

    showSkillDraft(id) {
      return getSkillManager().showDraft(id);
    },

    approveSkillDraft(id, name) {
      return getSkillManager().approveDraft(id, name, BACKGROUND_CONTEXT);
    },

    rejectSkillDraft(id) {
      return getSkillManager().rejectDraft(id, BACKGROUND_CONTEXT);
    },

    setApprovalHandler(handler) {
      approvalManager.setHandler(handler);
    },

    resolveApproval(requestId, allow, decidedBy, reason) {
      return approvalManager.resolve(requestId, allow, decidedBy, reason);
    },

    listPendingApprovals() {
      return approvalManager.listPending();
    },

    getUsage,
    decisionModelStatus,

    async sessions() {
      // `liveRun` is the evidence the record cannot carry on its own (#126): a session whose stream
      // is live is working even though no hook has fired for minutes.
      const [records, live] = await Promise.all([
        sessionManager.list(),
        sessionManager.liveSessions(),
      ]);
      return records.map((record) => ({ ...record, liveRun: live.has(record.key) }));
    },

    supervisorConfig() {
      return sessionManager.supervisorSettings();
    },

    createChatSession(input) {
      return sessionManager.createChat(input);
    },

    async enqueueControlUiPrompt(request) {
      const sessions = await harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);
      // The Control UI sends public keys; a stored key that is sensitive or unsafe to route is
      // reachable only through its alias (#112), exactly as the read projection serves it.
      const record = findPublicSession(Object.values(sessions?.sessions ?? {}), request.sessionKey);
      if (record === undefined || record.state === "archived") {
        throw new Error("Unknown session");
      }
      const conversation = await harness.conversation(record.conversationId, BACKGROUND_CONTEXT);
      if (conversation === undefined) throw new Error("Session conversation is unavailable");
      // Parity with `runtime.prompt()`: a browser turn reloads the hot zone and syncs this
      // conversation's agent change before the admission is stored.
      const { role } = await prepareConversation(conversation);
      const refusal = role === "owner" ? await budgetGuard.refusal() : undefined;
      return conversation.commit(async (tx) => {
        const doc = await tx.doc(ControlUiPromptDoc);
        const existing = doc.requests[request.requestId];
        if (existing !== undefined) {
          return {
            requestId: existing.requestId,
            sessionKey: existing.sessionKey,
            taskId: existing.taskId,
          };
        }
        if (
          refusal !== undefined &&
          (request.mode !== "steer" || (await tx.doc(LiveDoc, conversation.id)).run === undefined)
        ) {
          throw new Error(refusal);
        }
        const input = {
          sessionKey: request.sessionKey,
          conversationId: record.conversationId,
          requestId: request.requestId,
          text: request.text,
          mode: request.mode,
          // The role as resolved *here*, before the task commits anything (#112 review): reading
          // it back inside the task would materialize a fresh `ConversationRoleDoc` (role "owner")
          // and mislabel a guest's browser turn.
          role,
        };
        // Bound the document before it grows again; the settling task prunes as well.
        pruneControlUiPrompts(doc.requests, Date.now());
        const taskId = await tx.createTask(controlUiChatTask, input, {
          conversationId: record.conversationId,
          ownership: { kind: "conversation" },
          background: true,
        });
        doc.requests[request.requestId] = {
          requestId: request.requestId,
          taskId: String(taskId),
          sessionKey: request.sessionKey,
          source: "browser",
          text: request.text,
          settled: false,
          createdAt: Date.now(),
          settledAt: null,
        };
        return {
          requestId: request.requestId,
          sessionKey: request.sessionKey,
          taskId: String(taskId),
        };
      }, BACKGROUND_CONTEXT);
    },

    spawnSubagent(input) {
      return sessionManager.spawn(input);
    },

    spawnWarmSubagent(input) {
      return sessionManager.spawnWarm(input);
    },

    leaseStatus() {
      return sessionManager.leaseStatus();
    },

    breakLease(reason) {
      return sessionManager.breakLease(reason);
    },

    steerSession(key, message, fromConversationId) {
      return sessionManager.steer(key, message, fromConversationId);
    },

    continueSession(key) {
      return sessionManager.continueSession(key);
    },

    /**
     * The object handed to the session tools. Exposed because the tools reach the manager through
     * this proxy: a test that calls `steerSession` directly skips the hop where the caller's
     * conversation id was dropped, which is exactly the bug the #130 re-review found.
     */
    sessionTools: sessionsProxy,

    closeSession(key, closeOptions, closeHooks) {
      return sessionManager.close(key, closeOptions, closeHooks);
    },

    pruneSessions(pruneOptions) {
      return sessionManager.pruneSessions(pruneOptions);
    },

    sendSessionMessage(input) {
      return sessionManager.sendMessage(input);
    },

    readSessionInbox(input) {
      return sessionManager.readInbox(input);
    },

    supervisorTick(nowMs) {
      return sessionManager.supervisorTick(nowMs);
    },

    sweepOrphanedSessions() {
      return sessionManager.sweepOrphanedSessions();
    },

    reclaimSession(key, nowMs, reason) {
      return sessionManager.reclaimSession(key, nowMs, reason);
    },

    noteSessionActivity(conversationId, delta) {
      return sessionManager.noteActivity(conversationId, delta ?? 0);
    },

    thinking() {
      return resolveModelThinking(configStore.get());
    },

    loopGuardStats() {
      return loopGuard.stats();
    },

    async toolUsage() {
      // The durable doc holds the lifetime counts; the in-memory map holds what this process has
      // seen since the last flush, so the two add up (#113).
      const stored = await harness.snapshot(ToolUsageDoc, BACKGROUND_CONTEXT);
      const merged: ToolUsageState = {
        calls: { ...stored?.calls },
        nested: { ...stored?.nested },
        updatedAt: 0,
      };
      for (const [name, count] of Object.entries(toolCounters.calls)) {
        merged.calls[name] = (merged.calls[name] ?? 0) + count;
      }
      for (const [name, count] of Object.entries(toolCounters.nested)) {
        merged.nested[name] = (merged.nested[name] ?? 0) + count;
      }
      const parts = [
        describeToolUsage(summarizeToolUsage(merged)),
        loopGuard.stats() === null
          ? null
          : describeLoopGuard(loopGuard.stats() ?? { soft: 0, hard: 0 }),
      ].filter((part): part is string => part !== null);
      return parts.length === 0 ? null : parts.join(" · ");
    },

    toolExposure() {
      const exposure = describeToolPolicy(registry.snapshot().installed(), toolPolicy());
      return {
        ...exposure,
        codemode: codemodeSandbox !== undefined,
        // Every name the registry holds, whatever the exposure policy did with it: the role gate
        // classifies names, not exposures, so a tool removed from the model surface is still a name
        // a conversation could reach through `codemode` (#114).
        names: [
          ...new Set([...exposure.offered, ...exposure.deferred, ...exposure.removed]),
        ].toSorted(),
      };
    },

    hotZoneStatus() {
      return hotZone.status();
    },

    reloadHotZone(force = false) {
      return hotZone.reload(force);
    },

    setOwnerNotifier(fn) {
      ownerNotifier = fn;
    },

    configHealth() {
      return configStore.health();
    },

    openCodeAuthSummary() {
      // Report what *this process* hydrated at boot, not what is on disk now: a key saved through
      // the dashboard only becomes effective after the restart it triggers (#131). The old `??`
      // re-resolved the stores, but hydration has already set OPENCODE_API_KEY, so the fallback
      // labelled a file key as `env` (#140 P2-5). No fallback beats a wrong answer.
      return config.openCodeAuth;
    },

    compactionStatus() {
      const behavior = configStore.get();
      const model = (options.models ?? defaultModels()).getModel(
        behavior.model.provider,
        behavior.model.modelId,
      );
      return describeCompaction(
        resolveCompactionSettings(behavior.harness.compaction, model?.contextWindow ?? 0),
      );
    },

    createBackup: createBackupNow,

    backupStatus() {
      const sets = listBackupSets(backupsDir);
      const newest = sets[0];
      const enabled = configStore.get().backups.enabled;
      if (newest === undefined) {
        return { sets: 0, newestAt: null, ageHours: null, enabled };
      }
      const ageHours =
        Math.round(((Date.now() - Date.parse(newest.createdAt)) / 3_600_000) * 10) / 10;
      return { sets: sets.length, newestAt: newest.createdAt, ageHours, enabled };
    },

    listBackups() {
      return listBackups(backupsDir);
    },

    deployReport() {
      return buildDeployReport({
        dataDir: config.dataDir,
        slot: config.slot,
        generation: config.generation,
        liveDir: config.liveDir,
        stagingDir: config.stagingDir,
        ...(config.workspaceDir !== undefined ? { workspaceDir: config.workspaceDir } : {}),
        historyLimit: 8,
      });
    },

    async requestRebuild(ref: string, reason?: string) {
      const queued = writeRebuildRequest(config.brokerDir ?? resolve(config.dataDir, "../broker"), {
        ref,
        reason,
        slot: config.slot,
        generation: config.generation,
      });
      return {
        id: queued.request.id,
        ref: queued.request.ref,
        digest: queued.digest,
        path: queued.path,
      };
    },

    resolveTelegramUser(userId: number) {
      return resolveUserAccess(userId, configStore.get());
    },

    async conversationForUser(access: ResolvedUserAccess) {
      const behavior = configStore.get();
      personaManager.setPersonasDir(resolvePersonasDir(behavior, config));

      const convId = await getOrCreateUserConversationId(
        harness,
        access,
        config.allowedTelegramUserId,
        BACKGROUND_CONTEXT,
      );
      const conv = await resolveConversation(convId);

      // Ensure user's conversation has a persona assigned if absent
      await harness.commit(async (tx) => {
        const personaDoc = await tx.doc(ConversationPersonaDoc, conv.id);
        if (!personaDoc.name) {
          personaDoc.name = access.persona;
        }
      }, BACKGROUND_CONTEXT);

      const convCwd = roleCwd(access.role, config);
      await conv.configure(
        buildConversationAgentChange(behavior, convCwd, access.role, access.maxTurns),
        BACKGROUND_CONTEXT,
      );
      return conv;
    },

    async setConversationPersona(conversationId: ConversationId, name: string) {
      const behavior = configStore.get();
      personaManager.setPersonasDir(resolvePersonasDir(behavior, config));
      const safeName = sanitizePersonaName(name);
      personaManager.ensurePersonaSeeded(safeName);
      await harness.commit(async (tx) => {
        const doc = await tx.doc(ConversationPersonaDoc, conversationId);
        doc.name = safeName;
      }, BACKGROUND_CONTEXT);
      return safeName;
    },

    async getConversationPersona(conversationId: ConversationId) {
      const behavior = configStore.get();
      const doc = await harness.snapshot(
        ConversationPersonaDoc,
        conversationId,
        BACKGROUND_CONTEXT,
      );
      return doc?.name ?? behavior.personas.defaultPersona;
    },

    prompt,

    async abort(conversationId?: ConversationId) {
      const target = await resolveConversation(conversationId);
      await target.abort(BACKGROUND_CONTEXT);
    },

    async reset(handoff?: string, conversationId?: ConversationId) {
      const target = await resolveConversation(conversationId);
      await target.reset(handoff, BACKGROUND_CONTEXT);
    },

    async compact(instructions?: string, conversationId?: ConversationId) {
      const target = await resolveConversation(conversationId);
      const taskId = await target.compact(instructions, BACKGROUND_CONTEXT);
      const settled = await harness.waitForTask(taskId, BACKGROUND_CONTEXT);
      if (settled.state.outcome.status === "completed") {
        return "Compaction completed.";
      }
      return `Compaction ended with status: ${settled.state.outcome.status}.`;
    },

    startHeartbeat() {
      writeHeartbeat();
      void writeUsageSnapshot();
      stopHeartbeat();
      heartbeatTimer = setInterval(writeHeartbeat, config.heartbeatIntervalMs);
      backupTimer = setInterval(() => {
        void budgetGuard.ensure().catch((err: unknown) => {
          console.error("[pi-phoenix] Budget guard startup failed:", err);
        });
        void maybeRunScheduledBackup().catch((err: unknown) => {
          console.error("[pi-phoenix] Scheduled SQLite backup failed:", err);
        });
        void writeUsageSnapshot();
        void flushToolUsage().catch(() => undefined);
      }, 60_000);
      backupTimer.unref();
      // #126: a map scan per interval that writes only when it acts. The interval is read at boot
      // (the thresholds T1/T2 are hot-reloaded on every tick); the loop is deliberately not a durable
      // task because a task phase cannot commit, and every supervisor action is a commit.
      const supervisor = sessionManager.supervisorSettings();
      if (supervisor.enabled) {
        supervisorTimer = setInterval(() => {
          void sessionManager.supervisorTick().catch((error: unknown) => {
            console.error("[pi-phoenix] Session supervisor tick failed:", error);
          });
        }, supervisor.intervalMs);
        supervisorTimer.unref();
      }
    },

    stopHeartbeat,

    async handlePostBootNotices() {
      const tasks: TaskId[] = [];
      const ingest = async (path: string, notice: BootNotice, matches: () => boolean) => {
        const id = await importBootNotice(harness, bootNoticeTask, notice);
        if (matches()) removeFileIfExists(path);
        if (id !== undefined) tasks.push(id);
      };

      const rollback = readJsonIfExists<RollbackNotice>(ipc.rollbackNoticePath);
      if (rollback !== undefined) {
        const crashTail = existsSync(rollback.crashLogPath)
          ? readFileSync(rollback.crashLogPath, "utf8").slice(-3_000)
          : "(no crash log captured)";
        await ingest(
          ipc.rollbackNoticePath,
          {
            id: `rollback:${rollback.rolledBackAt}`,
            message: `⚠️ Rollback triggered: slot "${rollback.failedSlot}" (gen ${rollback.failedGeneration}) failed to boot. Restored slot: "${rollback.restoredSlot}". Reason: ${rollback.reason}`,
            prompt: [
              `[SYSTEM ROLLBACK NOTICE] Slot "${rollback.failedSlot}" (generation ${rollback.failedGeneration}) failed; the Watchdog restored "${rollback.restoredSlot}".`,
              `Reason: ${rollback.reason}`,
              "Captured crash log:",
              crashTail,
              "Summarize what went wrong and whether you can fix it in the staging slot.",
            ].join("\n"),
          },
          () =>
            readJsonIfExists<RollbackNotice>(ipc.rollbackNoticePath)?.rolledBackAt ===
            rollback.rolledBackAt,
        );
      }

      // A crash restart used to be invisible: post-boot notices covered rollback, swap, rebuild and
      // wake-ups, but not "I died and came back" — so a 3 a.m. crash loop sent zero messages (#93).
      // The watchdog writes last-crash.log on every crash; announce it once, deduped by mtime.
      if (rollback === undefined && existsSync(ipc.lastCrashLogPath)) {
        const crashStat = statSync(ipc.lastCrashLogPath);
        const crashMarkPath = join(config.dataDir, "last-crash-announced.json");
        const announced = readJsonIfExists<{ mtimeMs: number }>(crashMarkPath);
        if (announced?.mtimeMs !== crashStat.mtimeMs) {
          const firstLine =
            readFileSync(ipc.lastCrashLogPath, "utf8")
              .split("\n")
              .map((line) => line.trim())
              .find((line) => line !== "") ?? "(no crash log content)";
          const id = `crash:${String(crashStat.mtimeMs)}`;
          await ingest(
            crashMarkPath,
            {
              id,
              message: `♻️ Restarted after a crash (gen ${config.generation}): ${firstLine}`,
            },
            () => true,
          );
          writeJsonAtomic(crashMarkPath, { mtimeMs: crashStat.mtimeMs, announcedAt: Date.now() });
        }
      }

      const swap = readJsonIfExists<SwapSuccessNotice>(ipc.swapSuccessNoticePath);
      if (swap !== undefined) {
        await ingest(
          ipc.swapSuccessNoticePath,
          {
            id: `swap:${swap.generation}:${swap.swappedAt}`,
            message: `✅ Phoenix switched cleanly to slot "${swap.slot}" (gen ${swap.generation}): ${swap.reason}`,
          },
          () =>
            readJsonIfExists<SwapSuccessNotice>(ipc.swapSuccessNoticePath)?.swappedAt ===
            swap.swappedAt,
        );
      }

      const brokerDir = config.brokerDir ?? resolve(config.dataDir, "../broker");
      const rebuildPath = join(brokerDir, "rebuild-result.json");
      const rebuild = readJsonIfExists<RebuildResult>(rebuildPath);
      if (rebuild !== undefined) {
        const icon = rebuild.status === "succeeded" ? "✅" : "⚠️";
        await ingest(
          rebuildPath,
          {
            id: `rebuild:${rebuild.id}:${rebuild.completedAt}`,
            message: `${icon} Host container rebuild (${rebuild.status}) for ref "${rebuild.ref}"${rebuild.resolvedSha ? ` @ ${rebuild.resolvedSha.slice(0, 8)}` : ""}: ${rebuild.summary}`,
          },
          () => readJsonIfExists<RebuildResult>(rebuildPath)?.id === rebuild.id,
        );
      }

      const wakeup = readJsonIfExists<WakeupNotice>(ipc.wakeupNoticePath);
      if (wakeup !== undefined) {
        const delayMs = Math.min(Math.max(wakeup.delaySeconds ?? 0, 0), 3_600) * 1_000;
        await ingest(
          ipc.wakeupNoticePath,
          {
            id: `wakeup:${wakeup.requestedAt}`,
            dueAt: (options.now?.() ?? Date.now()) + delayMs,
            message: `⏰ Wake-up (${wakeup.reason ?? "queued wake-up"}) from ${wakeup.requestedBy ?? "unknown"}: running the queued turn.`,
            prompt: wakeup.prompt,
          },
          () =>
            readJsonIfExists<WakeupNotice>(ipc.wakeupNoticePath)?.requestedAt ===
            wakeup.requestedAt,
        );
      }

      await Promise.all(tasks.map((id) => harness.waitForTask(id, BACKGROUND_CONTEXT)));
    },

    async close() {
      stopHeartbeat();
      // #113: the pending counters are the only record of this process's calls — flush before the
      // harness closes, and let one failing subsystem close the others anyway.
      await guardedStep("flushToolUsage", () => flushToolUsage());
      await guardedStep("approvalManager.stop", () => approvalManager.stop());
      await guardedStep("mcpManager.close", () => mcpManager.close());
      await guardedStep("harness.close", async () => {
        try {
          await harness.close(BACKGROUND_CONTEXT);
        } finally {
          execution.close();
        }
      });
      await guardedStep("codemodeSandbox.close", () => codemodeSandbox?.close());
      await guardedStep("memoryManager.close", () => memoryManager.close());
    },
  };
}
