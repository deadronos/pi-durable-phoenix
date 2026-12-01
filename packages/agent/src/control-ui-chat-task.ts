import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  defineTask,
  type EntryId,
  SubmissionSettled,
} from "@earendil-works/pi-durable";
import {
  type ControlUiPromptMode,
  ControlUiPromptDoc,
  type ControlUiPromptRecord,
} from "@pi-phoenix/core";

import { controlUiInputEntry, controlUiPromptEntry } from "./control-ui-provenance.ts";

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
        if (conversation === undefined) return;
        await runtime.commit(async (tx) => {
          // A rerun after a crash finds the admission it already stored.
          const existing = await tx.submissionByRequest(
            runtime.conversationId,
            task.input.requestId,
          );
          if (existing !== undefined) return;
          await conversation.admit(tx, {
            type: "input",
            content: task.input.text,
            requestId: task.input.requestId,
            entry: controlUiPromptEntry(task.input.requestId) ?? controlUiInputEntry("browser"),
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
        const signal = await runtime.readSignal(
          SubmissionSettled,
          task.state.checkpoint.key,
          context,
        );
        let answer = "";
        if (signal?.kind === "value") {
          const settled = signal.value;
          if (
            settled.status === "done" &&
            settled.type === "input" &&
            settled.answer !== undefined
          ) {
            answer = await deps.readAssistantText(
              task.input.conversationId,
              settled.answer,
              context,
            );
          }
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
