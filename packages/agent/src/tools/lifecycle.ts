import { join, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
  defineExtension,
  defineTool,
  hook,
  ROOT_CONVERSATION_ID,
  section,
  type ToolExecutionApi,
  ToolTask,
} from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import {
  isDelegatedWorkerConversation,
  roleCwd,
  SessionMessagesDoc,
  SessionsDoc,
} from "@pi-phoenix/core";
import {
  ConversationPersonaDoc,
  ConversationRoleDoc,
  evaluateToolPermission,
  isWithinDir,
  oppositeSlot,
  type PersonaFileName,
  type PersonaManager,
  type PhoenixConfigStore,
  type RestartFlagPayload,
  type SlotName,
  UserConversationsDoc,
} from "@pi-phoenix/core";
import { createDeployTools } from "./deploy.ts";
import { createSessionTools, type PhoenixSessionsApi, type SessionIo } from "./sessions.ts";

// The staging preflight lives in `deploy.ts` with the tools that run it; re-exported because
// `packages/agent/test/preflight.test.ts` imports it from this module.
export { runStagingPreflight } from "./deploy.ts";

/**
 * Tools a delegated worker must never hold, because each one creates work that outlives it with the
 * *owner's* authority (#114 review P1-1).
 *
 * `SUBAGENT_FORBIDDEN_TOOLS` removes the two deploy tools at conversation creation; these three are
 * gated in the hook instead, because a *chat* keeps them: the gate asks "is this conversation a
 * delegated worker" (a session `kind`), not "is this role the owner" — every worker conversation has
 * role `owner`.
 *
 * - `cron_add` admits a permanent scheduled prompt into the owner conversation with the owner's tool
 *   set; the worker is gone long before it fires.
 * - `phoenix_queue_wakeup` queues durable work that runs *as the owner* on the next boot.
 * - `phoenix_sync_staging` is `rmSync` + `cpSync` over the slot the owner is editing.
 *
 * Both promotions are provenance-stamped (`source: "cron"` / `"system"`), so this is not the
 * owner-voiced forgery #128 closed — it is durable owner-*authority* work minted by a delegate.
 *
 * `subagent_continue` (#141) joined them for the same reason: it starts a *new* run with a fresh
 * round window on a session that already spent its own, so a child that could call it could keep a
 * sibling (or itself, via a helper) working past the cap its owner set — unbounded spend decided by a
 * delegate. The owner keeps the resume lever; `main` is the owner conversation.
 */
export const DELEGATION_RESERVED_TOOLS: ReadonlySet<string> = new Set([
  "cron_add",
  "phoenix_queue_wakeup",
  "phoenix_sync_staging",
  "subagent_continue",
]);

export interface PhoenixExtensionOptions {
  slot: SlotName;
  generation: number;
  liveDir: string;
  stagingDir: string;
  workspaceDir?: string;
  brokerDir?: string;
  dataDir: string;
  configStore: PhoenixConfigStore;
  personaManager: PersonaManager;
  /** Live hot-zone status, surfaced by `phoenix_status`. */
  hotZoneStatus?: () => unknown;
  /** Session store (subagents); undefined when sessions are unavailable. */
  sessions?: PhoenixSessionsApi;
  onSwapRequested: (flag: RestartFlagPayload) => void;
}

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

export function createPhoenixExtension(options: PhoenixExtensionOptions) {
  const targetSlot = oppositeSlot(options.slot);
  const sessionsApi: PhoenixSessionsApi | undefined = options.sessions;
  const {
    phoenixSessions,
    subagentSpawn,
    subagentSteer,
    subagentContinue,
    subagentClose,
    subagentPrune,
    subagentLeaseBreak,
  } = createSessionTools(sessionsApi);
  const {
    phoenixStatus,
    phoenixSyncStaging,
    phoenixPreflight,
    phoenixRequestSwap,
    phoenixRequestRebuild,
    phoenixQueueWakeup,
  } = createDeployTools(options);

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

  const resolvePersonasDirFromStore = () => {
    const behavior = options.configStore.get();
    if (behavior.personas.dir?.trim()) {
      return resolve(behavior.personas.dir.trim());
    }
    return options.workspaceDir !== undefined
      ? join(options.workspaceDir, "personas")
      : join(options.dataDir, "personas");
  };

  const makePersonaSection = (
    sectionKey: string,
    fileName: PersonaFileName,
    sectionOpts?: { ownerOrCustomPersonaOnly?: boolean },
  ) =>
    section(sectionKey, async (input, context) => {
      const behavior = options.configStore.get();
      const personasDir = resolvePersonasDirFromStore();
      options.personaManager.setPersonasDir(personasDir);

      const roleDoc = await input.read.snapshot(ConversationRoleDoc, input.conversationId, context);
      const role =
        roleDoc?.role ?? (input.conversationId === ROOT_CONVERSATION_ID ? "owner" : "guest");
      const personaDoc = await input.read.snapshot(
        ConversationPersonaDoc,
        input.conversationId,
        context,
      );
      const personaName = personaDoc?.name ?? behavior.personas.defaultPersona;

      if (
        sectionOpts?.ownerOrCustomPersonaOnly &&
        role !== "owner" &&
        personaName === behavior.personas.defaultPersona
      ) {
        return undefined;
      }

      return options.personaManager.readPersonaFile(personaName, fileName);
    });

  return defineExtension({
    name: "phoenix-lifecycle",
    sections: [
      section("phoenix-runtime", async (input, context) => {
        const behavior = options.configStore.get();
        const personasDir = resolvePersonasDirFromStore();
        const roleDoc = await input.read.snapshot(
          ConversationRoleDoc,
          input.conversationId,
          context,
        );
        const role =
          roleDoc?.role ?? (input.conversationId === ROOT_CONVERSATION_ID ? "owner" : "guest");
        const personaDoc = await input.read.snapshot(
          ConversationPersonaDoc,
          input.conversationId,
          context,
        );
        const persona = personaDoc?.name ?? behavior.personas.defaultPersona;

        if (role !== "owner") {
          return [
            "You are pi-phoenix, a helpful personal AI assistant.",
            `Active persona: ${persona}`,
            `Caller role: ${role}`,
            ...(role === "trusted" && options.workspaceDir !== undefined
              ? [`Readable workspace: ${options.workspaceDir}`]
              : []),
          ].join("\n");
        }

        return [
          "You are pi-phoenix, a self-modifying durable personal AI assistant.",
          `Active slot: ${options.slot} (generation ${options.generation})`,
          `Staging slot: ${targetSlot} at ${options.stagingDir}`,
          `Active persona: ${persona} (personas dir: ${personasDir})`,
          `Runtime config: ${options.configStore.configPath}`,
          ...(options.workspaceDir !== undefined
            ? [`Persistent workspace: ${options.workspaceDir}`]
            : []),
          "",
          "Workflow reuse: search published skills with `skill_search` before improvising a recurring workflow. Use `skill_show` to review prose, or `skill_invoke` for parameterized prose or typed entrypoints. Qualifying verified turns may stage a draft for owner approval.",
          "",
          "Self-modification rules:",
          "1. Self-edits target the staging slot. Exception: `<live slot>/packages/agent/src/hot/` is a hot zone — files there are re-imported at the next turn, so small tool modules can be written in place (keep them stateless, keep extension names stable). Structural changes still need a swap.",
          "2. Before editing, call `phoenix_sync_staging` if the staging slot may be stale.",
          "3. Register new agent-authored extensions in `src/tools/custom/index.ts`.",
          "4. Run `phoenix_preflight` (TypeScript 7 + oxlint + oxfmt) and fix any errors.",
          "5. Call `phoenix_request_swap` with a concise reason to switch to the staging slot.",
          "6. If a swap fails at boot, the Watchdog rolls back automatically and provides the crash log so you can fix staging.",
          "7. In Docker, you have passwordless `sudo` inside the container; persist system package installs in `/app/runtime/data/init.sh` so they survive image rebuilds.",
          "8. Work that must happen after a restart (e.g. verifying a redeploy) should be queued with `phoenix_queue_wakeup` before requesting the swap/rebuild — this turn will not survive it.",
          "8. Runtime behavior (models, compaction, retry, roles, personas) can be edited in `phoenix.config.json` without a code swap.",
          "9. For changes to `packages/watchdog`, `Dockerfile`, or `deploy/` that have been pushed to origin, call `phoenix_request_rebuild` (requires explicit owner Telegram approval) to queue a host-side Docker rebuild.",
        ].join("\n");
      }),
      makePersonaSection("agents", "AGENTS.md"),
      makePersonaSection("soul", "SOUL.md"),
      makePersonaSection("user", "USER.md", { ownerOrCustomPersonaOnly: true }),
      makePersonaSection("memory", "MEMORY.md", { ownerOrCustomPersonaOnly: true }),
    ],
    tools: [
      phoenixStatus,
      phoenixSyncStaging,
      phoenixPreflight,
      phoenixRequestSwap,
      phoenixRequestRebuild,
      phoenixQueueWakeup,
      phoenixSessions,
      sessionSend,
      sessionInbox,
      subagentSpawn,
      subagentSteer,
      subagentContinue,
      subagentClose,
      subagentPrune,
      subagentLeaseBreak,
    ],
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          const behavior = options.configStore.get();
          const personasDir = resolvePersonasDirFromStore();
          options.personaManager.setPersonasDir(personasDir);

          const roleDoc = await api.snapshot(ConversationRoleDoc, api.conversationId, context);
          const role =
            roleDoc?.role ?? (api.conversationId === ROOT_CONVERSATION_ID ? "owner" : "guest");

          // A separate Telegram conversation cannot participate in the owner's shared sessions.
          if (
            role === "owner" &&
            api.conversationId !== ROOT_CONVERSATION_ID &&
            (call.name === "phoenix_sessions" ||
              call.name.startsWith("subagent_") ||
              call.name.startsWith("session_"))
          ) {
            const users = await api.snapshot(UserConversationsDoc, context);
            if (Object.values(users?.byUserId ?? {}).includes(api.conversationId)) {
              return {
                block: "Shared Phoenix sessions are scoped to the primary owner conversation.",
              };
            }
          }

          const rawPath =
            typeof (call.arguments as { path?: unknown }).path === "string"
              ? ((call.arguments as { path?: string }).path as string)
              : undefined;

          // Persona files belong to main: a subagent session may read them (section prompt)
          // but never write them, and never touch the memory store directly.
          //
          // "Subagent" is a *session kind*, not "any conversation that is not the root" (#114): a
          // Control UI chat and a cron job's private conversation both have role `owner` too, and the
          // old test refused them `memory_*` with "a subagent must report back".
          const cwd = roleCwd(role, {
            stagingDir: options.stagingDir,
            ...(options.workspaceDir === undefined ? {} : { workspaceDir: options.workspaceDir }),
            dataDir: options.dataDir,
          });
          if (role === "owner" && api.conversationId !== ROOT_CONVERSATION_ID) {
            const sessions = await api.snapshot(SessionsDoc, context);
            if (isDelegatedWorkerConversation(sessions?.sessions, api.conversationId)) {
              if (call.name.startsWith("memory_")) {
                return {
                  block: `Memory tools are owned by the main session; a subagent must report back instead of writing memory.`,
                };
              }
              if (DELEGATION_RESERVED_TOOLS.has(call.name)) {
                return {
                  block: `\`${call.name}\` is reserved for the main session: a subagent must report back rather than create durable owner work.`,
                };
              }
              if (call.name === "write" || call.name === "edit") {
                // Resolve against the conversation's own cwd, the one it was configured with —
                // checking relative paths against `dataDir` left the guard blind (#114).
                const target =
                  rawPath === undefined
                    ? undefined
                    : isWithinDir(rawPath, personasDir, cwd)
                      ? rawPath
                      : undefined;
                if (target !== undefined) {
                  return {
                    block: `Persona files (${personasDir}) are written by the main session only. Subagents must report findings back instead.`,
                  };
                }
              }
            }
          }

          const deniedReason = evaluateToolPermission({
            role,
            toolName: call.name,
            rawPath,
            cwd,
            stagingDir: options.stagingDir,
            workspaceDir: options.workspaceDir,
            personasDir,
            hotDirs: [join(options.liveDir, "packages", "agent", "src", "hot")],
            allowedDataFiles: [join(options.dataDir, "init.sh"), options.configStore.configPath],
            behavior,
          });

          if (deniedReason !== undefined) {
            return { block: deniedReason };
          }
          return undefined;
        },
      }),
    ],
  });
}
