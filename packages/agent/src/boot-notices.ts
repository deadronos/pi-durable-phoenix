import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  defineDocFamily,
  defineTask,
  ROOT_CONVERSATION_ID,
  SubmissionSettled,
  type EntryId,
  type Harness,
} from "@earendil-works/pi-durable";
import { withOriginMarker } from "@pi-phoenix/core";
import { originEntry } from "./control-ui/provenance.ts";

export type BootNotice = {
  id: string;
  message: string;
  prompt?: string;
  dueAt?: number;
};

const BootNoticeReceipt = defineDocFamily<{ imported: boolean }, null>({
  kind: "phoenix.boot_notice_receipt",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ imported: false }),
  checkpointWhen: () => true,
});

type BootCheckpoint = { phase: "start" } | { phase: "finish" };

export function createBootNoticeTask(
  send: (text: string, id: string) => Promise<void>,
  readAnswer: (entryId: EntryId, context: Context) => Promise<string>,
) {
  async function enqueue(text: string, id: string): Promise<boolean> {
    try {
      await send(text, id);
      return true;
    } catch (error) {
      console.error("[pi-phoenix] Post-boot delivery pending:", error);
      return false;
    }
  }

  return defineTask<BootNotice, BootCheckpoint, null>({
    name: "phoenix.boot_notice",
    version: 1,
    initial: () => ({ phase: "start" }),
    abort: (_task, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    phases: {
      async start(task, runtime, context) {
        const { id, dueAt, message, prompt } = task.input;
        if (dueAt !== undefined && dueAt > runtime.now()) {
          await runtime.sleepUntil(dueAt, { phase: "start" }, context);
          return;
        }
        if (!(await enqueue(message, `boot:${id}:notice`))) {
          await runtime.sleepUntil(runtime.now() + 5_000, { phase: "start" }, context);
          return;
        }
        const conversation =
          prompt === undefined
            ? undefined
            : await runtime.conversation(ROOT_CONVERSATION_ID, context);
        await runtime.commit(async (tx) => {
          if (conversation === undefined || prompt === undefined) {
            return { status: "terminal", outcome: { status: "completed", result: null } };
          }
          await conversation.admit(tx, {
            type: "input",
            content: withOriginMarker(prompt, { source: "system", reason: "boot" }),
            entry: originEntry({ source: "system", reason: "boot" }),
            requestId: id,
            whenBusy: "followUp",
            notify: { taskId: runtime.taskId, key: "answered" },
          });
          return {
            status: "sleeping",
            signals: [SubmissionSettled.key("answered")],
            checkpoint: { phase: "finish" },
          };
        }, context);
      },

      async finish(task, runtime, context) {
        const signal = await runtime.readSignal(SubmissionSettled, "answered", context);
        const settled = signal?.kind === "value" ? signal.value : undefined;
        let answer = "(Completed with no text response.)";
        if (
          settled?.status === "done" &&
          settled.type === "input" &&
          settled.answer !== undefined
        ) {
          answer = (await readAnswer(settled.answer, context)) || answer;
        } else if (settled?.status === "unanswered") {
          answer = `Run ended without an answer (${settled.reason}).`;
        }
        if (!(await enqueue(answer, `boot:${task.input.id}:answer`))) {
          await runtime.sleepUntil(runtime.now() + 5_000, { phase: "finish" }, context);
          return;
        }
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: { status: "completed", result: null },
          }),
          context,
        );
      },
    },
  });
}

export async function importBootNotice(
  harness: Harness,
  task: ReturnType<typeof createBootNoticeTask>,
  notice: BootNotice,
) {
  return harness.commit(async (tx) => {
    const receipt = await tx.doc(BootNoticeReceipt, notice.id, null);
    if (receipt.imported) return undefined;
    receipt.imported = true;
    return tx.createTask(task, notice, {
      conversationId: ROOT_CONVERSATION_ID,
      ownership: { kind: "conversation" },
      background: true,
    });
  }, BACKGROUND_CONTEXT);
}
