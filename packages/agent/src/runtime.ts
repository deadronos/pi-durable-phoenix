import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
  defineExtension,
  type Extension,
  Harness,
  hook,
  ROOT_CONVERSATION_ID,
  ToolTask,
  UsageDoc,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import {
  appendAuditEvent,
  ConversationPersonaDoc,
  ConversationRoleDoc,
  resolveCompactionSettings,
  getIpcPaths,
  PersonaManager,
  PhoenixConfigStore,
  readAuditEvents,
  resolvePersonasDir,
  sanitizePersonaName,
  type ToolExposurePolicy,
  type ToolUsageState,
} from "@pi-phoenix/core";
import { DEFAULT_SESSION_RETENTION, SessionsDoc } from "./sessions/state.ts";
import { createMemoryExtension } from "@pi-phoenix/memory/extension";
import { MemoryManager } from "@pi-phoenix/memory/storage";
import { ApprovalManager, ApprovalsDoc, createApprovalExtension } from "./approvals.ts";
import { createBootNoticeTask } from "./boot-notices.ts";
import { createCronExtension, CronManager, extractTextFromEntryRecord } from "./cron.ts";
import { createExecutionEnvironments } from "./execution-env.ts";
import { createControlUiChatTask } from "./control-ui-chat-task.ts";
import { createControlUiProjection } from "./control-ui-projection.ts";
import { HotZone } from "./hotzone.ts";
import { createSessionActivityExtension, type SessionActivityApi } from "./session-activity.ts";
import { createBudgetGuard, usageStateToCounters } from "./budget/index.ts";
import { createDecisionService } from "./decision-model.ts";
import { createSubagentTask, SessionManager } from "./sessions.ts";
import type { PhoenixSessionsApi } from "./tools/sessions.ts";
import { McpManager } from "./mcp.ts";
import { PluginManager } from "./plugins.ts";
import { createSkillsExtension, SkillManager } from "./skills.ts";
import { buildPhoenixRegistry } from "./tools/index.ts";
import { createLoopGuardExtension } from "./loop-guard.ts";
import { createUntrustedExtension } from "./untrusted.ts";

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

import type { PhoenixRuntime, PhoenixRuntimeOptions } from "./runtime/types.ts";
export type {
  PhoenixRuntime,
  PhoenixRuntimeOptions,
  PromptOptions,
  SessionPruneResult,
} from "./runtime/types.ts";
import { createApprovalsApi } from "./runtime/approvals.ts";
import { createBackup } from "./runtime/backup.ts";
import { createControlUiApi } from "./runtime/control-ui.ts";
import { createConversation } from "./runtime/conversation.ts";
import { createControlApi } from "./runtime/control.ts";
import { buildConversationAgentChange } from "./runtime/agent-change.ts";
import { createLifecycle } from "./runtime/lifecycle.ts";
import { createMcpApi } from "./runtime/mcp.ts";
import { createPluginsApi } from "./runtime/plugins.ts";
import { createSessionsApi } from "./runtime/sessions.ts";
import { createToolingApi, createToolUsageWriter } from "./runtime/tooling.ts";
import { createSkillsApi } from "./runtime/skills.ts";
import { readConversationEntryText } from "./runtime/entry-text.ts";
import { createUsage } from "./runtime/usage.ts";

export { readConversationEntryText } from "./runtime/entry-text.ts";
export { formatLiveStatus, normalizeShowThinking } from "./runtime/status.ts";
export type { ShowThinking } from "./runtime/status.ts";
export type { UsageSnapshot } from "./runtime/usage.ts";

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
  const auditPath = join(config.dataDir, "deploy-history.jsonl");
  const nowFn = options.now ?? Date.now;
  const budgetGuard = createBudgetGuard({
    harness: () => harness,
    settings: () => configStore.get().budget,
    now: nowFn,
    usageReader: {
      readUsage: async (context) => usageStateToCounters(await harness.usage(context)),
      readSessionUsage: async (context) => {
        const rows = Object.values((await harness.snapshot(SessionsDoc, context))?.sessions ?? {});
        const entries = await Promise.all(
          rows.map(async ({ conversationId, key }) => {
            const usage = await harness.snapshot(UsageDoc, conversationId, context);
            const counters = Object.values(
              usageStateToCounters(usage ?? { models: {}, tools: {} }),
            );
            const total = counters.reduce(
              (sum, item) => ({
                tokens: sum.tokens + item.tokens,
                usd: sum.usd + item.usd,
              }),
              { tokens: 0, usd: 0 },
            );
            return [key, total] as const;
          }),
        );
        return Object.fromEntries(entries);
      },
    },
    sinks: {
      audit: (notice) => {
        if (
          readAuditEvents(auditPath, Number.MAX_SAFE_INTEGER).some(
            (event) => event.details?.budgetNoticeId === notice.id,
          )
        ) {
          return;
        }
        appendAuditEvent(auditPath, {
          timestamp: new Date(nowFn()).toISOString(),
          type: "budget",
          summary: notice.text,
          details: { budgetNoticeId: notice.id },
        });
      },
      telegram: (notice) => proactiveHandler(notice.text, notice.id),
    },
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
  const usageSnapshotPath = join(config.dataDir, "usage-snapshot.json");

  const usage = createUsage({ harness, decisionService, snapshotPath: usageSnapshotPath });
  const writeUsageSnapshot = usage.writeUsageSnapshot;
  const flushToolUsage = createToolUsageWriter({ harness, loopGuard, toolCounters }).flush;

  // A backup of agent.sqlite alone is not a restore: memory.sqlite, telegram.sqlite and the config
  // are written against it. One stamp per set keeps them coherent (#57).
  const backup = createBackup(config, configStore, ipc, backupsDir);

  const conversation = createConversation({
    config,
    harness,
    root,
    configStore,
    personaManager,
    hotZone,
    cronManager,
    budgetGuard,
    getSkillManager,
    models,
    writeUsageSnapshot,
  });

  const lifecycle = createLifecycle({
    config,
    ipc,
    harness,
    now: options.now,
    budgetGuard,
    backup,
    flushToolUsage,
    writeUsageSnapshot,
    approvalManager,
    mcpManager,
    execution,
    codemodeSandbox,
    memoryManager,
    sessionManager,
    bootNoticeTask,
    cronManager,
  });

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

    ...createPluginsApi(pluginManager),
    ...createMcpApi(mcpManager),

    ...createSkillsApi(getSkillManager),

    ...createApprovalsApi(approvalManager),

    ...usage.api,

    ...createSessionsApi(sessionManager, sessionsProxy),
    ...createControlUiApi({
      harness,
      prepareConversation: conversation.prepareConversation,
      budgetGuard,
      controlUiChatTask,
    }),

    ...createToolingApi({
      configStore,
      models,
      harness,
      registry,
      toolPolicy,
      codemodeSandbox,
      loopGuard,
      toolCounters,
      hotZone,
    }),

    setOwnerNotifier(fn) {
      ownerNotifier = fn;
    },

    ...createControlApi(config, configStore),
    ...backup.api,

    ...conversation.api,

    ...lifecycle,
  };
}
