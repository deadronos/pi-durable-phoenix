import { ControlUiPromptDoc } from "./prompt-doc.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Conversation, LiveDoc } from "@earendil-works/pi-durable";
import { pruneControlUiPrompts, type PhoenixBehaviorConfig, type UserRole } from "@pi-phoenix/core";
import { SessionsDoc } from "../sessions/state.ts";
import { findPublicSession } from "./projection.ts";
import type { BudgetGuard } from "../budget/index.ts";
import { type createControlUiChatTask } from "./chat-task.ts";
import type { PhoenixRuntime } from "../runtime.ts";

/**
 * The browser-turn admission: a Control UI prompt becomes a durable task in the session's
 * conversation, with the same hot-zone/config preparation a Telegram turn gets (#112).
 *
 * Moved verbatim out of the factory (#122 criterion 3). The role is resolved *before* the task is
 * created — reading it back inside the task would materialize a fresh role doc and mislabel a
 * guest's turn.
 */
export function createControlUiApi(deps: {
  harness: PhoenixRuntime["harness"];
  prepareConversation: (
    target: Conversation,
  ) => Promise<{ behavior: PhoenixBehaviorConfig; role: UserRole }>;
  budgetGuard: BudgetGuard;
  controlUiChatTask: ReturnType<typeof createControlUiChatTask>;
}): Pick<PhoenixRuntime, "enqueueControlUiPrompt"> {
  const { harness, prepareConversation, budgetGuard, controlUiChatTask } = deps;
  return {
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
  };
}
