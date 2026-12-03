import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
  defineExtension,
  type Extension,
  type Harness,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import {
  getIpcPaths,
  PersonaManager,
  resolvePersonasDir,
  sanitizePersonaName,
  type ToolExposurePolicy,
  type ToolUsageState,
} from "@pi-phoenix/core";
import { createMemoryExtension } from "@pi-phoenix/memory/extension";
import { MemoryManager } from "@pi-phoenix/memory/storage";
import { ApprovalManager, ApprovalsDoc, createApprovalExtension } from "./approvals.ts";
import { createBootNoticeTask } from "./boot-notices.ts";
import { createCronExtension, CronManager, extractTextFromEntryRecord } from "./cron.ts";
import { createExecutionEnvironments } from "./execution-env.ts";
import { createControlUiChatTask } from "./control-ui/chat-task.ts";
import { createControlUiProjection } from "./control-ui/projection.ts";
import { HotZone } from "./hotzone.ts";
import { createSessionActivityExtension, type SessionActivityApi } from "./session-activity.ts";
import { createDecisionService } from "./decision-model.ts";
import { createSubagentTask, type SessionManager } from "./sessions.ts";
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
import { createRuntimeBudgetGuard } from "./runtime/budget.ts";
import { createRuntimeConfigStore } from "./runtime/config-store.ts";
import { createControlUiApi } from "./control-ui/admission.ts";
import { createConversation } from "./runtime/conversation.ts";
import { createControlApi } from "./runtime/control.ts";
import { initRootConversation, openRuntimeHarness } from "./runtime/harness.ts";
import { createLifecycle } from "./runtime/lifecycle.ts";
import { createMcpApi } from "./runtime/mcp.ts";
import { createPluginsApi } from "./runtime/plugins.ts";
import {
  createRuntimeSessionManager,
  createSessionsApi,
  createSessionsProxy,
  recoverSessionsOnBoot,
} from "./runtime/sessions.ts";
import {
  createToolingApi,
  createToolUsageExtension,
  createToolUsageWriter,
} from "./runtime/tooling.ts";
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
  const configStore = createRuntimeConfigStore(config, () => ownerNotifier);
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
  const budgetGuard = createRuntimeBudgetGuard({
    harness: () => harness,
    configStore,
    now: nowFn,
    auditPath,
    proactiveHandler,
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
  const toolUsageExtension = createToolUsageExtension(toolCounters);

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
  const sessionsProxy = createSessionsProxy(() => sessionManagerRef);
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

  harness = await openRuntimeHarness({
    storage,
    models,
    registry,
    configStore,
    execution,
    now: options.now,
    onStorageFailed: options.onStorageFailed,
  });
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
  const sessionManager = createRuntimeSessionManager({
    harness,
    registry,
    subagentTask,
    initialBehavior,
    config,
    configStore,
    now: options.now,
    defaultBudgetTokens: options.defaultBudgetTokens,
    defaultUsdBudget: options.defaultUsdBudget,
  });
  sessionManagerRef = sessionManager;
  sessionActivityRef = {
    noteTool: async (conversationId, delta, uncertainTool) =>
      sessionManager.noteActivity(conversationId, delta, uncertainTool),
    noteMessage: async (conversationId) => sessionManager.noteActivity(conversationId),
  };
  const root = await initRootConversation({ harness, initialBehavior, config });

  await recoverSessionsOnBoot(sessionManager);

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
