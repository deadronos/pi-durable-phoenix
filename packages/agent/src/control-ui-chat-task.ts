import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  defineTask,
  type EntryId,
  ROOT_CONVERSATION_ID,
  type SubmissionRecord,
  SubmissionSettled,
} from "@earendil-works/pi-durable";
import {
  type ControlUiPromptMode,
  ControlUiPromptDoc,
  type ControlUiPromptRecord,
  ConversationRoleDoc,
  pruneControlUiPrompts,
  type UserRole,
  withOriginMarker,
} from "@pi-phoenix/core";

import { originEntry, promptOrigin } from "./control-ui-provenance.ts";

export type ControlUiChatInput = {
  sessionKey: string;
  conversationId: ConversationId;
  requestId: string;
  text: string;
  mode: ControlUiPromptMode;
};

const COMPLETED = {
  status: "terminal",
  outcome: { status: "completed", result: null },
} as const;

export type ControlUiChatCheckpoint = { phase: "admit" } | { phase: "settled"; key: string };

export type ControlUiChatTaskDeps = {
  readAssistantText(
    conversationId: ConversationId,
    entryId: EntryId,
    context: Context,
  ): Promise<string>;
  /** Idempotent owner-channel mirror, called again when a settled phase reruns. */
  onSettled?(record: ControlUiPromptRecord, answer: string): Promise<void>;
};

/**
 * One browser prompt: admit it with its stable request ID, wait for that submission to
 * settle, then mark the prompt record settled and hand the answer to the owner mirror.
 *
 * Every phase commits a state, including the paths that find nothing to do: a phase that returns
 * without durable progress faults the task, which would drop the answer and leave the prompt
 * record in flight forever.
 */
export function createControlUiChatTask(deps: ControlUiChatTaskDeps) {
  return defineTask<ControlUiChatInput, ControlUiChatCheckpoint, null>({
    name: "phoenix.control-ui-chat",
    version: 1,
    initial: () => ({ phase: "admit" }),
    phases: {
      admit: async (task, runtime, context) => {
        const runKey = `web:${task.input.requestId}`;
        const conversation = await runtime.conversation(runtime.conversationId, context);
        if (conversation === undefined) {
          // The conversation is gone, so the prompt can never be answered. Record the outcome
          // instead of faulting, and settle the record so retention can drop it.
          return;
        }

        await runtime.commit(async (tx) => {
          // A rerun after a crash finds the admission it already stored.
          const existing = await tx.submissionByRequest(
            runtime.conversationId,
            task.input.requestId,
          );
          if (existing !== undefined) return;
          const roleDoc = await tx.doc(ConversationRoleDoc, runtime.conversationId);
          const role: UserRole =
            roleDoc.role ?? (runtime.conversationId === ROOT_CONVERSATION_ID ? "owner" : "guest");
          // #76/#112 parity with `runtime.prompt()`: the model sees where the turn came from,
          // and the transcript badge reads the same origin from the entry's data.
          const origin = promptOrigin(task.input.requestId, role);
          await conversation.admit(tx, {
            type: "input",
            content: withOriginMarker(task.input.text, origin),
            requestId: task.input.requestId,
            entry: originEntry(origin),
            whenBusy: task.input.mode,
            notify: { taskId: runtime.taskId, key: runKey },
          });
          return {
            status: "sleeping",
            signals: [SubmissionSettled.key(runKey)],
            checkpoint: { phase: "settled", key: runKey },
          };
        }, context);
      },

      settled: async (task, runtime, context) => {
        let settled: SubmissionRecord | undefined;
        const signal = await runtime.readSignal(
          SubmissionSettled,
          task.state.checkpoint.key,
          context,
        );
        if (signal?.kind === "value") settled = signal.value;
        let answer = "";
        if (
          settled?.status === "done" &&
          settled.type === "input" &&
          settled.answer !== undefined
        ) {
          answer = await deps.readAssistantText(task.input.conversationId, settled.answer, context);
        }

        let record: ControlUiPromptRecord | undefined;
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(ControlUiPromptDoc);
          const current = doc.requests[task.input.requestId];
          if (current !== undefined && !current.settled) {
            current.settled = true;
            current.settledAt = runtime.now();
            record = { ...current };
          }
          pruneControlUiPrompts(doc.requests, runtime.now());
          return COMPLETED;
        }, context);
        if (record !== undefined && deps.onSettled !== undefined) {
          await deps.onSettled(record, answer);
        }
      },
    },
    abort: async (task, runtime, context) => {
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(ControlUiPromptDoc);
        const current = doc.requests[task.input.requestId];
        if (current !== undefined && !current.settled) {
          current.settled = true;
          current.settledAt = runtime.now();
        }
        return { status: "terminal", outcome: { status: "aborted" } } as const;
      }, context);
    },
  });
}
