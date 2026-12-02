import {
  type ConversationId,
  defineExtension,
  GenerationTask,
  hook,
  ToolTask,
} from "@earendil-works/pi-durable";

/**
 * Per-session liveness (#126).
 *
 * `state` is a claim, not evidence: a run that never settles leaves `state: "running"` and
 * `updatedAt` frozen at the last transition, which is indistinguishable from healthy long work.
 * These hooks feed the one signal that *does* move while work happens — a tool starting or
 * finishing, and the model producing a message — into the session row, so the supervisor can tell
 * "working" from "gone" without guessing from wall clock alone.
 *
 * The hooks are deliberately cheap and non-blocking: a failure to record activity must never block a
 * tool call or a generation, so every callback swallows its own errors.
 */
export interface SessionActivityApi {
  /** A tool call started (`delta: 1`) or finished (`delta: -1`) in this conversation. */
  noteTool(conversationId: ConversationId, delta: 1 | -1, uncertainTool?: string): Promise<void>;
  /** The model produced a message in this conversation. */
  noteMessage(conversationId: ConversationId): Promise<void>;
}

/** Run activity bookkeeping; a failure is a diagnostic, never a reason to break the call. */
async function note(run: () => Promise<void> | undefined): Promise<void> {
  try {
    await run();
  } catch {
    // Liveness bookkeeping must never break the call it describes.
  }
}

export function createSessionActivityExtension(deps: {
  /** Resolves lazily: the extension is installed before the `SessionManager` exists. */
  api: () => SessionActivityApi | undefined;
}): ReturnType<typeof defineExtension> {
  return defineExtension({
    name: "phoenix-session-activity",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (_call, api) => {
          await note(() => deps.api()?.noteTool(api.conversationId, 1));
          return undefined;
        },
        // Runs for every result the tool task writes — success, error, block, interrupt, abort — so
        // the counter cannot leak a call that threw or was cut off (#126).
        afterTool: async (call, result, api) => {
          const uncertain = result.diagnostics?.some(
            (diagnostic) => diagnostic.code === "interrupted",
          );
          await note(() =>
            deps.api()?.noteTool(api.conversationId, -1, uncertain ? call.name : undefined),
          );
          return undefined;
        },
      }),
      hook(GenerationTask, {
        // A long model stream has no tool in flight; keep it visible as activity so the supervisor
        // does not nudge a session that is waiting on the provider.
        beforeRequest: async (_request, api) => {
          await note(() => deps.api()?.noteMessage(api.conversationId));
          return undefined;
        },
        afterResponse: async (_message, api) => {
          await note(() => deps.api()?.noteMessage(api.conversationId));
        },
      }),
    ],
  });
}
