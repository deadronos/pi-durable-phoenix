import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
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
  type LiveState,
  ROOT_CONVERSATION_ID,
  type Storage,
  type UsageState,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import {
  type AgentConfig,
  appendAuditEvent,
  type BackupEntry,
  DEFAULT_SESSION_RETENTION,
  buildDeployReport,
  ConversationPersonaDoc,
  ConversationRoleDoc,
  createMemoryExtension,
  createSqliteBackup,
  type DeployReport,
  getIpcPaths,
  getOrCreateUserConversationId,
  type HeartbeatPayload,
  listBackups,
  MemoryManager,
  PersonaManager,
  type PhoenixBehaviorConfig,
  PhoenixConfigStore,
  pruneBackups,
  readJsonIfExists,
  type RebuildResult,
  removeFileIfExists,
  type ResolvedUserAccess,
  resolvePersonasDir,
  resolveUserAccess,
  type RestartFlagPayload,
  type RollbackNotice,
  sanitizePersonaName,
  type SwapSuccessNotice,
  type SessionPrunePlan,
  type SessionRecord,
  type SubagentReport,
  type UserRole,
  type WakeupNotice,
  writeJsonAtomic,
} from "@pi-phoenix/core";
import {
  ApprovalManager,
  type ApprovalRequest,
  createApprovalExtension,
  type PendingApproval,
} from "./approvals.ts";
import { createCronExtension, CronManager, extractTextFromEntryRecord } from "./cron.ts";
import { HotZone, type HotZoneStatus } from "./hotzone.ts";
import { createSubagentTask, SessionManager } from "./sessions.ts";
import type { PhoenixSessionsApi } from "./tools/lifecycle.ts";
import { McpManager, type McpServerStatus } from "./mcp.ts";
import { type PluginLoadResult, PluginManager } from "./plugins.ts";
import { buildPhoenixRegistry } from "./tools/index.ts";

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
}

export interface PhoenixRuntimeOptions {
  config: AgentConfig;
  storage?: Storage;
  models?: Models;
  onSwapRequested: (flag: RestartFlagPayload) => void;
  onProactiveMessage?: (text: string) => Promise<void>;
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

export interface PhoenixRuntime {
  readonly harness: Harness;
  readonly root: Conversation;
  readonly config: AgentConfig;
  readonly configStore: PhoenixConfigStore;
  readonly personaManager: PersonaManager;
  readonly memoryManager: MemoryManager;
  readonly cronManager: CronManager;
  readonly pluginManager: PluginManager;
  readonly mcpManager: McpManager;
  readonly approvalManager: ApprovalManager;
  reloadPlugins(): Promise<PluginLoadResult>;
  listPlugins(): PluginLoadResult;
  mcpStatus(): McpServerStatus[];
  reloadMcp(): Promise<McpServerStatus[]>;
  setProactiveHandler(handler: (text: string) => Promise<void>): void;
  setApprovalHandler(handler: (request: ApprovalRequest) => Promise<void>): void;
  resolveApproval(
    requestId: string,
    allow: boolean,
    decidedBy?: string,
    reason?: string,
  ): Promise<{ ok: boolean; status: string; summary?: string }>;
  listPendingApprovals(): PendingApproval[];
  getUsage(): Promise<UsageSnapshot>;
  sessions(): Promise<SessionRecord[]>;
  spawnSubagent(input: {
    task: string;
    title?: string;
    slug?: string;
    persona?: string;
    budgetTokens?: number;
    usdBudget?: number;
    maxTurns?: number;
  }): Promise<SessionRecord>;
  spawnWarmSubagent(input: {
    task: string;
    budgetTokens?: number;
    usdBudget?: number;
    maxTurns?: number;
  }): Promise<SessionRecord>;
  leaseStatus(): Promise<{ holder: string | null; expiresAt: number }>;
  steerSession(key: string, message: string): Promise<{ ok: boolean; error?: string }>;
  closeSession(
    key: string,
    options?: { reason?: string },
  ): Promise<{ ok: boolean; error?: string }>;
  pruneSessions(options?: { dryRun?: boolean }): Promise<SessionPruneResult>;
  hotZoneStatus(): HotZoneStatus;
  reloadHotZone(force?: boolean): Promise<HotZoneStatus>;
  createBackup(): BackupEntry;
  listBackups(): BackupEntry[];
  deployReport(): Promise<DeployReport>;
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
  handlePostBootNotices(notify: (message: string) => Promise<void>): Promise<void>;
  close(): Promise<void>;
}

function extractTextFromEntry(entry: { model?: readonly unknown[] } | undefined): string {
  const message = entry?.model?.[0] as
    | { content?: readonly { type?: string; text?: string }[] }
    | undefined;
  if (!message || !Array.isArray(message.content)) {
    return "";
  }
  return message.content
    .filter(
      (block): block is { type: "text"; text: string } =>
        block?.type === "text" && typeof block.text === "string",
    )
    .map((block) => block.text)
    .join("\n")
    .trim();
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

export function formatLiveStatus(live: LiveState | undefined): string | undefined {
  if (!live?.run) {
    return undefined;
  }
  const turn = live.run.turns + 1;
  if (live.compactions && live.compactions.length > 0) {
    return `⏳ Compacting conversation context (turn ${turn})...`;
  }
  if (live.tools && live.tools.length > 0) {
    const sleeping = live.tools.find((t) => t.status === "sleeping");
    if (sleeping) {
      return `🔐 Waiting for approval on \`${sleeping.name}\` (turn ${turn})...`;
    }
    const running = live.tools.filter((t) => t.status === "running" || t.status === "waiting");
    if (running.length > 0) {
      const names = running.map((t) => t.name).join(", ");
      const header = `⏳ Running ${names} (turn ${turn})...`;
      // Surface the running tool's retained output tail so the wait is legible.
      const withOutput = running.find((t) => t.output !== undefined && t.output.trim() !== "");
      if (withOutput === undefined) return header;
      const tail = formatToolOutputTail(withOutput.output, withOutput.droppedLines);
      return `${header}\n  └ ${withOutput.name}\n${tail.join("\n")}`;
    }
  }
  if (live.generation?.retry) {
    return `⏳ Retrying model request (attempt ${live.generation.attempt}, turn ${turn})...`;
  }
  return `⏳ Thinking (turn ${turn})...`;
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
  mkdirSync(config.dataDir, { recursive: true });

  const configStore = new PhoenixConfigStore(config);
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

  let proactiveHandler: (text: string) => Promise<void> =
    options.onProactiveMessage ??
    (async (text) => {
      console.log(`[pi-phoenix] Proactive message:\n${text}`);
    });

  let cronManager!: CronManager;
  let harness!: Harness;
  const approvalManager = new ApprovalManager(() => harness);
  if (options.onApprovalRequested) {
    approvalManager.setHandler(options.onApprovalRequested);
  }
  const approvalExt = createApprovalExtension(configStore, approvalManager);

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
      onProactiveMessage: async (text) => {
        await proactiveHandler(text);
      },
    },
    () => cronManager,
  );
  const memoryExt = createMemoryExtension(memoryManager);
  const toolSearchExt = createToolSearchExtension();

  let codemodeSandbox: CodemodeSandbox | undefined;
  const extraExtensions: Extension[] = [
    cronBundle.extension,
    memoryExt,
    toolSearchExt,
    approvalExt,
  ];
  if (initialBehavior.codemode?.enabled) {
    const mb = initialBehavior.codemode.memoryLimitMb ?? 256;
    codemodeSandbox = new CodemodeSandbox({ memoryLimitBytes: mb * 1024 * 1024 });
    extraExtensions.push(createCodemodeExtension({ sandbox: codemodeSandbox }));
  }

  const storage = options.storage ?? (await openNodeSqliteStorage(ipc.sqlitePath));
  const models = options.models ?? builtinModels();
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
    leaseStatus: async () =>
      sessionManagerRef === undefined
        ? { holder: null, expiresAt: 0 }
        : sessionManagerRef.leaseStatus(),
    pruneSessions: async (pruneOptions) =>
      sessionManagerRef === undefined
        ? { plan: { archive: [], delete: [], protected: [] }, applied: false }
        : sessionManagerRef.pruneSessions(pruneOptions),
    steer: async (key, message) =>
      sessionManagerRef === undefined
        ? { ok: false, error: "Sessions are not ready yet." }
        : sessionManagerRef.steer(key, message),
    close: async (key, closeOptions) =>
      sessionManagerRef === undefined
        ? { ok: false, error: "Sessions are not ready yet." }
        : sessionManagerRef.close(key, closeOptions),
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
        return {
          steeringMode: b.harness.steeringMode,
          followUpMode: b.harness.followUpMode,
          retry: b.harness.retry,
          compaction: b.harness.compaction,
        };
      },
      env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? config.stagingDir }),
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
      },
    },
    BACKGROUND_CONTEXT,
  );

  let reportSink: ((report: SubagentReport) => Promise<void>) | undefined;
  const subagentTask = createSubagentTask({
    readAssistantText: (conversationId, entryId) =>
      readConversationEntryText(harness!, conversationId, entryId),
    onReport: async (report) => {
      if (reportSink !== undefined) await reportSink(report);
    },
    defaultBudgetTokens: options.defaultBudgetTokens ?? null,
    defaultUsdBudget: options.defaultUsdBudget ?? null,
    acquireLease: async (key) =>
      sessionManagerRef === undefined ? { ok: true } : sessionManagerRef.acquireLease(key),
    releaseLease: async (key) => {
      if (sessionManagerRef !== undefined) await sessionManagerRef.releaseLease(key);
    },
    afterSettled: async (key) => {
      if (sessionManagerRef !== undefined) await sessionManagerRef.maybeCompact(key);
    },
  });
  registry.install(defineExtension({ name: "phoenix-subagent", tasks: [subagentTask] }));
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
  await sessionManager.ensureMain(ROOT_CONVERSATION_ID);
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

  reportSink = async (report) => {
    const icon = report.status === "done" ? "🤖" : "⚠️";
    const text = `${icon} Subagent ${report.key} ${report.status}:\n${report.summary}`;
    try {
      await prompt(text, { requestId: `report:${report.id}`, whenBusy: "followUp" });
    } catch (error) {
      console.error(
        `[pi-phoenix] Failed to deliver subagent report ${report.id}:`,
        error instanceof Error ? error.message : error,
      );
    }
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

  harness.resume();
  cronManager = new CronManager(harness, cronBundle.cronTask);
  await cronManager.syncHeartbeatJob(initialBehavior.heartbeat, BACKGROUND_CONTEXT);

  const backupsDir = resolve(config.dataDir, "../backups");
  const auditPath = join(config.dataDir, "deploy-history.jsonl");
  const usageSnapshotPath = join(config.dataDir, "usage-snapshot.json");

  let heartbeatTimer: NodeJS.Timeout | undefined;
  let backupTimer: NodeJS.Timeout | undefined;

  const getUsage = async (): Promise<UsageSnapshot> => {
    const [usage, inspection] = await Promise.all([
      harness.usage(BACKGROUND_CONTEXT),
      harness.inspect(BACKGROUND_CONTEXT),
    ]);
    return summarizeUsage(usage, inspection.tasks.length);
  };

  const writeUsageSnapshot = async (): Promise<void> => {
    try {
      const snap = await getUsage();
      writeJsonAtomic(usageSnapshotPath, snap);
    } catch {
      // Non-fatal: snapshot is best-effort for Watchdog Dashboard
    }
  };

  const createBackupNow = (): BackupEntry => {
    const behavior = configStore.get();
    const entry = createSqliteBackup(ipc.sqlitePath, backupsDir, "agent");
    pruneBackups(backupsDir, behavior.backups?.retainCount ?? 7);
    appendAuditEvent(auditPath, {
      timestamp: new Date().toISOString(),
      type: "backup",
      slot: config.slot,
      generation: config.generation,
      summary: `Created SQLite backup ${entry.name} (${Math.round(entry.sizeBytes / 1024)} KiB)`,
      details: { name: entry.name, sizeBytes: entry.sizeBytes },
    });
    return entry;
  };

  const maybeRunScheduledBackup = () => {
    const cfg = configStore.get().backups;
    if (!cfg?.enabled || !existsSync(ipc.sqlitePath)) {
      return;
    }
    const existing = listBackups(backupsDir);
    const intervalMs = (cfg.intervalHours ?? 24) * 3_600_000;
    const latestMs = existing[0] ? Date.parse(existing[0].createdAt) : 0;
    if (Date.now() - latestMs >= intervalMs) {
      try {
        createBackupNow();
      } catch (err) {
        console.error("[pi-phoenix] Scheduled SQLite backup failed:", err);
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
  };

  const resolveConversation = async (conversationId?: ConversationId): Promise<Conversation> => {
    if (conversationId === undefined || conversationId === ROOT_CONVERSATION_ID) {
      return root;
    }
    return (await harness.conversation(conversationId, BACKGROUND_CONTEXT)) ?? root;
  };

  const prompt = async (content: string, promptOptions?: PromptOptions): Promise<string> => {
    const target = await resolveConversation(promptOptions?.conversationId);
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
    const convCwd = role === "owner" ? config.stagingDir : (config.workspaceDir ?? config.dataDir);
    await target.configure(
      buildConversationAgentChange(behavior, convCwd, role, userRule?.maxTurns),
      BACKGROUND_CONTEXT,
    );

    let stopProgressWatch: (() => void) | undefined;
    if (promptOptions?.onProgress) {
      let lastStatus = "";
      const emitStatus = (live: LiveState | undefined) => {
        const text = formatLiveStatus(live);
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
      const submission = await target.submit(
        {
          type: "input",
          content,
          requestId: promptOptions?.requestId,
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
        return extractTextFromEntry(answer) || "(Completed with no text response.)";
      }
      const reason = "reason" in settled ? settled.reason : "unknown";
      const detail = "detail" in settled && settled.detail ? `: ${settled.detail}` : "";
      return `Run ended without an answer (${reason}${detail}).`;
    } finally {
      stopProgressWatch?.();
    }
  };

  return {
    harness,
    root,
    config,
    configStore,
    personaManager,
    memoryManager,
    cronManager,
    pluginManager,
    mcpManager,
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

    setProactiveHandler(handler) {
      proactiveHandler = handler;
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

    sessions() {
      return sessionManager.list();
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

    steerSession(key, message) {
      return sessionManager.steer(key, message);
    },

    closeSession(key, closeOptions) {
      return sessionManager.close(key, closeOptions);
    },

    pruneSessions(pruneOptions) {
      return sessionManager.pruneSessions(pruneOptions);
    },

    hotZoneStatus() {
      return hotZone.status();
    },

    reloadHotZone(force = false) {
      return hotZone.reload(force);
    },

    createBackup: createBackupNow,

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

      const convCwd =
        access.role === "owner" ? config.stagingDir : (config.workspaceDir ?? config.dataDir);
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
      heartbeatTimer.unref();
      backupTimer = setInterval(() => {
        maybeRunScheduledBackup();
        void writeUsageSnapshot();
      }, 60_000);
      backupTimer.unref();
    },

    stopHeartbeat,

    async handlePostBootNotices(notify) {
      const rollback = readJsonIfExists<RollbackNotice>(ipc.rollbackNoticePath);
      if (rollback !== undefined) {
        removeFileIfExists(ipc.rollbackNoticePath);
        const crashTail = existsSync(rollback.crashLogPath)
          ? readFileSync(rollback.crashLogPath, "utf8").slice(-3_000)
          : "(no crash log captured)";

        await notify(
          [
            `⚠️ Rollback triggered: slot "${rollback.failedSlot}" (gen ${rollback.failedGeneration}) failed to boot.`,
            `Restored slot: "${rollback.restoredSlot}".`,
            `Reason: ${rollback.reason}`,
            "",
            "Feeding crash diagnostics back to the agent...",
          ].join("\n"),
        );

        const diagnosis = await prompt(
          [
            `[SYSTEM ROLLBACK NOTICE]`,
            `Your previous swap to slot "${rollback.failedSlot}" (generation ${rollback.failedGeneration}) failed and the Watchdog rolled back to "${rollback.restoredSlot}".`,
            `Reason: ${rollback.reason}`,
            "",
            "Captured crash log:",
            "```",
            crashTail,
            "```",
            "",
            "Summarize what went wrong concisely and tell the user whether you can fix it in the staging slot.",
          ].join("\n"),
          { requestId: `rollback:${rollback.rolledBackAt}` },
        );
        await notify(diagnosis);
        return;
      }

      const swapSuccess = readJsonIfExists<SwapSuccessNotice>(ipc.swapSuccessNoticePath);
      if (swapSuccess !== undefined) {
        removeFileIfExists(ipc.swapSuccessNoticePath);
        await notify(
          `✅ Phoenix switched cleanly to slot "${swapSuccess.slot}" (gen ${swapSuccess.generation}): ${swapSuccess.reason}`,
        );
      }

      const brokerDir = config.brokerDir ?? resolve(config.dataDir, "../broker");
      const rebuildResultPath = join(brokerDir, "rebuild-result.json");
      const rebuildResult = readJsonIfExists<RebuildResult>(rebuildResultPath);
      if (rebuildResult !== undefined) {
        removeFileIfExists(rebuildResultPath);
        const icon = rebuildResult.status === "succeeded" ? "✅" : "⚠️";
        await notify(
          `${icon} Host container rebuild (${rebuildResult.status}) for ref "${rebuildResult.ref}"${rebuildResult.resolvedSha ? ` @ ${rebuildResult.resolvedSha.slice(0, 8)}` : ""}: ${rebuildResult.summary}`,
        );
      }
      // Wake-ups run last so the notices above have already been delivered and the
      // queued turn sees the post-restart state (new SHA, rollback, rebuild result).
      const wakeup = readJsonIfExists<WakeupNotice>(ipc.wakeupNoticePath);
      if (wakeup !== undefined) {
        removeFileIfExists(ipc.wakeupNoticePath);
        const delayMs = Math.min(Math.max(wakeup.delaySeconds ?? 0, 0), 3_600) * 1_000;
        if (delayMs > 0) {
          await new Promise((resolveDelay) => {
            const timer = setTimeout(resolveDelay, delayMs);
            timer.unref?.();
          });
        }
        const label = wakeup.reason ?? "queued wake-up";
        await notify(
          `⏰ Wake-up (${label}) from ${wakeup.requestedBy ?? "unknown"}: running the queued turn.`,
        );
        const answer = await prompt(wakeup.prompt, { requestId: `wakeup:${wakeup.requestedAt}` });
        await notify(answer);
      }
    },

    async close() {
      stopHeartbeat();
      mcpManager.close();
      await harness.close(BACKGROUND_CONTEXT);
      await codemodeSandbox?.close();
      memoryManager.close();
    },
  };
}
