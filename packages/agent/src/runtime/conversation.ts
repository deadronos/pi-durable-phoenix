import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import {
  AssistantEntry,
  type Conversation,
  type ConversationId,
  type Harness,
  type LiveState,
  LiveDoc,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import {
  ConversationPersonaDoc,
  ConversationRoleDoc,
  describeThinking,
  getOrCreateUserConversationId,
  type PersonaManager,
  type PhoenixBehaviorConfig,
  type PhoenixConfigStore,
  redactText,
  type ResolvedUserAccess,
  resolvePersonasDir,
  resolveUserAccess,
  roleCwd,
  sanitizePersonaName,
  type UserRole,
  withOriginMarker,
} from "@pi-phoenix/core";
import { SessionsDoc } from "../sessions/state.ts";
import type { BudgetGuard } from "../budget/index.ts";
import type { CronManager } from "../cron.ts";
import { originEntry, promptOrigin } from "../control-ui/provenance.ts";
import type { HotZone } from "../hotzone.ts";
import type { PhoenixRuntime, PromptOptions } from "../runtime.ts";
import type { SkillManager } from "../skills.ts";
import { buildConversationAgentChange } from "./agent-change.ts";
import { extractTextFromEntry } from "./entry-text.ts";
import { extractThinking, formatLiveStatus, normalizeShowThinking } from "./status.ts";
import { resolveModelThinking } from "./tooling.ts";

/**
 * Conversation turns and per-user conversations (#122 criterion 3): target resolution, the per-turn
 * preparation the Control UI shares, `prompt()`, abort/reset/compact, and the Telegram user ↔
 * conversation mapping. Moved verbatim out of the factory.
 */
export function createConversation(deps: {
  config: PhoenixRuntime["config"];
  harness: Harness;
  root: Conversation;
  configStore: PhoenixConfigStore;
  personaManager: PersonaManager;
  hotZone: HotZone;
  cronManager: CronManager;
  budgetGuard: BudgetGuard;
  getSkillManager: () => SkillManager;
  models: Models;
  writeUsageSnapshot: () => Promise<void>;
}): {
  api: Pick<
    PhoenixRuntime,
    | "resolveTelegramUser"
    | "conversationForUser"
    | "setConversationPersona"
    | "getConversationPersona"
    | "prompt"
    | "abort"
    | "reset"
    | "compact"
  >;
  prepareConversation: (
    target: Conversation,
  ) => Promise<{ behavior: PhoenixBehaviorConfig; role: UserRole }>;
} {
  const { config, harness, root, configStore, personaManager } = deps;
  const { hotZone, cronManager, budgetGuard, getSkillManager, models, writeUsageSnapshot } = deps;

  const resolveConversation = async (conversationId?: ConversationId): Promise<Conversation> => {
    if (conversationId === undefined || conversationId === ROOT_CONVERSATION_ID) {
      return root;
    }
    return (await harness.conversation(conversationId, BACKGROUND_CONTEXT)) ?? root;
  };

  /**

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
    const thinkingInfo = resolveModelThinking(behavior, models);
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
    prepareConversation,
    api: {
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
    },
  };
}
