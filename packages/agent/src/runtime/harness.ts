import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { type Conversation, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import {
  type AgentConfig,
  ConversationPersonaDoc,
  ConversationRoleDoc,
  type PhoenixBehaviorConfig,
  type PhoenixConfigStore,
  resolveCompactionSettings,
} from "@pi-phoenix/core";
import type { createExecutionEnvironments } from "../execution-env.ts";
import type { buildPhoenixRegistry } from "../tools/index.ts";
import { buildConversationAgentChange } from "./agent-change.ts";

/**
 * Opens the Pi Durable `Harness` with live config settings, parent-to-child role/persona
 * propagation, and storage failure reporting.
 */
export async function openRuntimeHarness(deps: {
  storage: Parameters<typeof Harness.open>[0];
  models: Models;
  registry: ReturnType<typeof buildPhoenixRegistry>;
  configStore: PhoenixConfigStore;
  execution: ReturnType<typeof createExecutionEnvironments>;
  now?: (() => number) | undefined;
  onStorageFailed?: (() => void) | undefined;
}): Promise<Harness> {
  const { storage, models, registry, configStore, execution, now, onStorageFailed } = deps;
  return Harness.open(
    storage,
    {
      models,
      registry,
      now,
      settings: () => {
        const b = configStore.get();
        const model = models.getModel(b.model.provider, b.model.modelId);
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
        if (report.kind === "storage_failed" && onStorageFailed !== undefined) {
          queueMicrotask(onStorageFailed);
        }
      },
    },
    BACKGROUND_CONTEXT,
  );
}

/**
 * Opens and configures the root conversation and ensures its owner role and default persona
 * documents are initialized.
 */
export async function initRootConversation(deps: {
  harness: Harness;
  initialBehavior: PhoenixBehaviorConfig;
  config: AgentConfig;
}): Promise<Conversation> {
  const { harness, initialBehavior, config } = deps;
  const agentChange = buildConversationAgentChange(initialBehavior, config.stagingDir, "owner");
  const root = await harness.root(BACKGROUND_CONTEXT, { agent: agentChange });

  await root.configure(agentChange, BACKGROUND_CONTEXT);

  await harness.commit(async (tx) => {
    const roleDoc = await tx.doc(ConversationRoleDoc, ROOT_CONVERSATION_ID);
    roleDoc.role = "owner";
    roleDoc.userId = config.allowedTelegramUserId;

    const personaDoc = await tx.doc(ConversationPersonaDoc, ROOT_CONVERSATION_ID);
    if (!personaDoc.name) {
      personaDoc.name = initialBehavior.personas.defaultPersona;
    }
  }, BACKGROUND_CONTEXT);

  return root;
}
