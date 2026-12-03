import { ControlUiPromptDoc } from "./prompt-doc.ts";
import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  defineTask,
  type EntryId,
  ROOT_CONVERSATION_ID,
  type SubmissionId,
  type SubmissionRecord,
  SubmissionSettled,
} from "@earendil-works/pi-durable";
import {
  type ControlUiPromptMode,
  type ControlUiPromptRecord,
  pruneControlUiPrompts,
  type UserRole,
  withOriginMarker,
} from "@pi-phoenix/core";

import { originEntry, promptOrigin } from "./provenance.ts";

export type ControlUiChatInput = {
  sessionKey: string;
  conversationId: ConversationId;
  requestId: string;
  text: string;
  mode: ControlUiPromptMode;
  /**
   * Role of the conversation when the prompt was admitted. Persisted tasks written before
   * #112's review may lack it — those fall back to the conversation's shape, never to a doc read.
   */
  role?: UserRole;
};

const COMPLETED = {
  status: "terminal",
  outcome: { status: "completed", result: null },
} as const;

/** Memo recording that this task already handed its answer to the owner channel. */
const MIRRORED_MEMO = "phoenix.control-ui-chat.mirrored";

export type ControlUiChatCheckpoint =
  | { phase: "admit" }
  /**
   * `key` is the signal this task waits on; `submission` is set only when `admit` adopted an
   * admission another task recorded (its settlement memo reaches that task, never this one).
   */
  | { phase: "settled"; key: string; submission?: number };

export type ControlUiChatTaskDeps = {
  readAssistantText(
    conversationId: ConversationId,
    entryId: EntryId,
    context: Context,
  ): Promise<string>;
  /** Idempotent owner-channel mirror, called again when a settled phase reruns. */
  onSettled?(record: ControlUiPromptRecord, answer: string): Promise<void>;
};

function isSettledSubmission(record: SubmissionRecord): boolean {
  return record.status === "done" || record.status === "unanswered";
}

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
          await runtime.commit(async (tx) => {
            const doc = await tx.doc(ControlUiPromptDoc);
            const current = doc.requests[task.input.requestId];
            if (current !== undefined && !current.settled) {
              current.settled = true;
              current.settledAt = runtime.now();
            }
            return {
              status: "terminal",
              outcome: {
                status: "failed",
                error: { message: "Session conversation is unavailable" },
              },
            } as const;
          }, context);
          return;
        }

        await runtime.commit(async (tx) => {
          // A rerun after a crash finds the admission it already stored.
          const existing = await tx.submissionByRequest(
            runtime.conversationId,
            task.input.requestId,
          );
          if (existing !== undefined) {
            // Never admit a second turn for one request ID.
            if (!isSettledSubmission(existing)) {
              // A live admission belongs to the task that made it: the settlement memo is
              // delivered to that task, so waiting here would sleep forever. Finish the record
              // too — this task will never answer it, so leaving it in flight would be exactly
              // the limbo #112 is about.
              const doc = await tx.doc(ControlUiPromptDoc);
              const current = doc.requests[task.input.requestId];
              if (current !== undefined && !current.settled) {
                current.settled = true;
                current.settledAt = runtime.now();
              }
              pruneControlUiPrompts(doc.requests, runtime.now());
              return {
                status: "terminal",
                outcome: { status: "aborted", reason: "admission already owned" },
              } as const;
            }
            return {
              status: "running",
              checkpoint: {
                phase: "settled",
                key: runKey,
                submission: Number(existing.id),
              },
            } as const;
          }
          const role: UserRole =
            task.input.role ??
            (runtime.conversationId === ROOT_CONVERSATION_ID ? "owner" : "guest");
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
        const adopted = task.state.checkpoint.submission;
        let settled: SubmissionRecord | undefined;
        if (adopted === undefined) {
          const signal = await runtime.readSignal(
            SubmissionSettled,
            task.state.checkpoint.key,
            context,
          );
          if (signal?.kind === "value") settled = signal.value;
        } else {
          await runtime.commit(async (tx) => {
            settled = await tx.submission(adopted as SubmissionId);
          }, context);
        }
        let answer = "";
        if (
          settled?.status === "done" &&
          settled.type === "input" &&
          settled.answer !== undefined
        ) {
          answer = await deps.readAssistantText(task.input.conversationId, settled.answer, context);
        }

        // 1. Read the prompt record without changing task state. Marking it settled belongs to
        //    the terminal commit below, so a crash before that commit reruns this phase.
        let record: ControlUiPromptRecord | undefined;
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(ControlUiPromptDoc);
          const current = doc.requests[task.input.requestId];
          if (current !== undefined && !current.settled) record = { ...current };
        }, context);

        // 2. Mirror before completing: a crash between the terminal commit and the mirror used to
        //    lose the owner-channel copy for good. The Telegram queue dedupes by request ID, so a
        //    rerun replays the mirror instead of duplicating it; the memo keeps this task itself
        //    from calling the sink twice.
        if (record !== undefined && deps.onSettled !== undefined) {
          const mirrored = await runtime.memo<boolean>(MIRRORED_MEMO, context);
          if (mirrored === undefined) {
            let delivered = false;
            try {
              await deps.onSettled(record, answer);
              delivered = true;
            } catch (error) {
              // A broken owner channel must not cost the answer, which is already in the
              // transcript: report it, leave the marker unwritten, and finish.
              runtime.report(error);
            }
            // The marker lands only after the sink returned; a crash before it replays the
            // mirror, which the owner channel dedupes by request ID.
            if (delivered) await runtime.memo(MIRRORED_MEMO, true, context);
          }
        }

        // 3. Terminal: mark the record settled, bound the document, and complete.
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(ControlUiPromptDoc);
          const current = doc.requests[task.input.requestId];
          if (current !== undefined && !current.settled) {
            current.settled = true;
            current.settledAt = runtime.now();
          }
          pruneControlUiPrompts(doc.requests, runtime.now());
          return COMPLETED;
        }, context);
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
