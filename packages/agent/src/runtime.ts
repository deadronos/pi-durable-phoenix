import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
  type AgentChange,
  AssistantEntry,
  type Conversation,
  type ConversationId,
  type Extension,
  Harness,
  ROOT_CONVERSATION_ID,
  type Storage,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import {
  type AgentConfig,
  ConversationPersonaDoc,
  ConversationRoleDoc,
  createMemoryExtension,
  getIpcPaths,
  getOrCreateUserConversationId,
  type HeartbeatPayload,
  MemoryManager,
  PersonaManager,
  type PhoenixBehaviorConfig,
  PhoenixConfigStore,
  readJsonIfExists,
  removeFileIfExists,
  type ResolvedUserAccess,
  resolvePersonasDir,
  resolveUserAccess,
  type RestartFlagPayload,
  type RollbackNotice,
  sanitizePersonaName,
  type SwapSuccessNotice,
  type UserRole,
  writeJsonAtomic,
} from "@pi-phoenix/core";
import { createCronExtension, CronManager, extractTextFromEntryRecord } from "./cron.ts";
import { McpManager, type McpServerStatus } from "./mcp.ts";
import { type PluginLoadResult, PluginManager } from "./plugins.ts";
import { buildPhoenixRegistry } from "./tools/index.ts";

export interface PhoenixRuntimeOptions {
  config: AgentConfig;
  storage?: Storage;
  models?: Models;
  onSwapRequested: (flag: RestartFlagPayload) => void;
  onProactiveMessage?: (text: string) => Promise<void>;
  now?: () => number;
}

export interface PromptOptions {
  requestId?: string;
  whenBusy?: "followUp" | "steer" | "reject";
  conversationId?: ConversationId;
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
  reloadPlugins(): Promise<PluginLoadResult>;
  listPlugins(): PluginLoadResult;
  mcpStatus(): McpServerStatus[];
  reloadMcp(): Promise<McpServerStatus[]>;
  setProactiveHandler(handler: (text: string) => Promise<void>): void;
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
  const extraExtensions: Extension[] = [cronBundle.extension, memoryExt, toolSearchExt];
  if (initialBehavior.codemode?.enabled) {
    const mb = initialBehavior.codemode.memoryLimitMb ?? 256;
    codemodeSandbox = new CodemodeSandbox({ memoryLimitBytes: mb * 1024 * 1024 });
    extraExtensions.push(createCodemodeExtension({ sandbox: codemodeSandbox }));
  }

  const storage = options.storage ?? (await openNodeSqliteStorage(ipc.sqlitePath));
  const models = options.models ?? builtinModels();
  const registry = buildPhoenixRegistry(
    {
      slot: config.slot,
      generation: config.generation,
      liveDir: config.liveDir,
      stagingDir: config.stagingDir,
      workspaceDir: config.workspaceDir,
      dataDir: config.dataDir,
      configStore,
      personaManager,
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

  let heartbeatTimer: NodeJS.Timeout | undefined;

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
  };

  const resolveConversation = async (conversationId?: ConversationId): Promise<Conversation> => {
    if (conversationId === undefined || conversationId === ROOT_CONVERSATION_ID) {
      return root;
    }
    return (await harness.conversation(conversationId, BACKGROUND_CONTEXT)) ?? root;
  };

  const prompt = async (content: string, promptOptions?: PromptOptions): Promise<string> => {
    const target = await resolveConversation(promptOptions?.conversationId);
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
      stopHeartbeat();
      heartbeatTimer = setInterval(writeHeartbeat, config.heartbeatIntervalMs);
      heartbeatTimer.unref();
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
