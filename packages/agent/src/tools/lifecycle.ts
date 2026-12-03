import { join, resolve } from "node:path";
import {
  defineExtension,
  hook,
  ROOT_CONVERSATION_ID,
  section,
  ToolTask,
} from "@earendil-works/pi-durable";
import { isDelegatedWorkerConversation, roleCwd } from "@pi-phoenix/core";
import { SessionsDoc } from "../sessions/state.ts";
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
import { createMessagingTools } from "./messaging.ts";
import { createSessionTools, type PhoenixSessionsApi } from "./sessions.ts";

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
  const { sessionSend, sessionInbox } = createMessagingTools(sessionsApi);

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
