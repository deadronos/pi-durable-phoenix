import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { SessionMessagesDoc } from "../sessions/message-policy.ts";
import { SessionsDoc } from "../sessions/state.ts";
import type { PhoenixSessionsApi, SessionIo } from "./sessions.ts";

/**
 * Inter-session messaging (#128): `session_send` and `session_inbox`. Split out of `lifecycle.ts`
 * for #122 criterion 3.
 *
 * These two are the only tools that commit session bookkeeping *themselves* (through `api`, not the
 * harness), so the `SessionIo` adapter that makes that safe lives here with them.
 */

/**
 * Bind session bookkeeping to the calling tool's own task. A tool may not use `harness.commit`
 * (it runs inside its call's task), so `session_send`/`session_inbox` commit through `api`.
 */
function sessionIo(
  api: Pick<ToolExecutionApi, "commit" | "snapshot">,
  context: Context,
): SessionIo {
  return {
    commit: (change) => api.commit(change, context),
    snapshotSessions: async () => (await api.snapshot(SessionsDoc, context))?.sessions ?? {},
    snapshotMessages: async () => api.snapshot(SessionMessagesDoc, context),
  };
}

export function createMessagingTools(sessionsApi: PhoenixSessionsApi | undefined) {
  const sessionSend = defineTool({
    name: "session_send",
    description:
      'Send a durable message to another session from inside a run: "parent", "main", or a sibling (same parent) session key. Delivered as an admission into the target conversation, stamped as a subagent message and fenced as untrusted text, so it can never appear as owner input. Rate-limited (3 per minute), hop-limited (3), budgeted (20 messages), bounded (4000 chars). replyWithinMs waits at most 60 s and returns "no reply yet" instead of blocking.',
    parameters: obj({
      to: str({
        description:
          '"parent", "main", or a sibling session key (same parent) from phoenix_sessions.',
      }),
      message: str({ description: "What to say. Max 4000 chars; put long content in a file." }),
      replyWithinMs: opt(
        int({
          description:
            "Wait up to this long for a reply (capped at 60000). A timeout is a normal result, not an error.",
          minimum: 0,
          maximum: 60_000,
        }),
      ),
    }),
    execute: async (args, api, context) => {
      if (sessionsApi === undefined) {
        return { output: [{ type: "text", text: "Sessions are not available in this build." }] };
      }
      const result = await sessionsApi.sendMessage(
        {
          fromConversationId: api.conversationId,
          to: args.to,
          body: args.message,
          ...(args.replyWithinMs === undefined ? {} : { replyWithinMs: args.replyWithinMs }),
        },
        sessionIo(api, context),
      );
      if (!result.ok) {
        return { output: [{ type: "text", text: result.error }], isError: true };
      }
      const waited = args.replyWithinMs !== undefined && args.replyWithinMs > 0;
      return {
        output: [
          {
            type: "text",
            text: [
              `Sent ${result.id} to ${result.to} (hop ${String(result.hops)}/3).`,
              waited
                ? result.reply === null
                  ? "No reply yet — carry on; the answer may arrive as a message later."
                  : `Reply from ${result.to}:
${result.reply}`
                : "Delivery is durable; the target reads it as a subagent message.",
            ].join("\n"),
          },
        ],
      };
    },
  });

  const sessionInbox = defineTool({
    name: "session_inbox",
    description:
      "Read messages other sessions sent to this session and mark them read. Messages addressed to a session are also admitted into its conversation, so this is a catch-up view (for example after a restart), not the only way to see them.",
    parameters: obj({
      since: opt(
        int({
          description:
            "Only messages created at or after this epoch-ms timestamp (includes read ones).",
          minimum: 0,
        }),
      ),
    }),
    // Not replay-safe: it marks messages read, and a rerun after a crash would find them already
    // read and return nothing — losing the content the first attempt never reported (#128 review P2-3).
    replay: "unsafe",
    execute: async (args, api, context) => {
      if (sessionsApi === undefined) {
        return { output: [{ type: "text", text: "Sessions are not available in this build." }] };
      }
      const inbox = await sessionsApi.readInbox(
        {
          conversationId: api.conversationId,
          ...(args.since === undefined ? {} : { since: args.since }),
        },
        sessionIo(api, context),
      );
      if (inbox.key === null) {
        return {
          output: [
            {
              type: "text",
              text: "This conversation is not a registered session, so it has no inbox.",
            },
          ],
          isError: true,
        };
      }
      if (inbox.messages.length === 0) {
        return { output: [{ type: "text", text: `No unread messages for ${inbox.key}.` }] };
      }
      return {
        output: [
          {
            type: "text",
            text: inbox.messages
              .map(
                (message) =>
                  `— ${message.id} from ${message.from} (hop ${String(message.hops)}/3, ${new Date(message.createdAt).toISOString()}):\n${message.body}`,
              )
              .join("\n\n"),
          },
        ],
      };
    },
  });

  return { sessionSend, sessionInbox };
}
