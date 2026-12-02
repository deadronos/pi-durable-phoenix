import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  defineExtension,
  defineTool,
  hook,
  ROOT_CONVERSATION_ID,
  section,
  type Tx,
  type ToolExecutionApi,
  ToolTask,
} from "@earendil-works/pi-durable";
import { bool, int, num, obj, opt, str } from "@earendil-works/pi-schema";
import {
  isDelegatedWorkerConversation,
  roleCwd,
  type SessionMessage,
  SessionMessagesDoc,
  type SessionRecord,
  SessionsDoc,
} from "@pi-phoenix/core";
import {
  ConversationPersonaDoc,
  ConversationRoleDoc,
  type DeployState,
  buildDeployReport,
  evaluateToolPermission,
  getIpcPaths,
  isValidGitRef,
  isWithinDir,
  oppositeSlot,
  type PersonaFileName,
  type PersonaManager,
  type PhoenixConfigStore,
  readJsonIfExists,
  type RestartFlagPayload,
  type SlotName,
  UserConversationsDoc,
  type WakeupNotice,
  writeJsonAtomic,
  writeRebuildRequest,
} from "@pi-phoenix/core";

const execFileAsync = promisify(execFile);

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
const DELEGATION_RESERVED_TOOLS: ReadonlySet<string> = new Set([
  "cron_add",
  "phoenix_queue_wakeup",
  "phoenix_sync_staging",
  "subagent_continue",
]);

/** Where a tool commits its own session bookkeeping (see `SessionIo` in `sessions.ts`). */
export type SessionIo = {
  commit: <T>(change: (tx: Tx) => T | Promise<T>) => Promise<T>;
  snapshotSessions: () => Promise<Record<string, SessionRecord>>;
  snapshotMessages: () => Promise<
    { messages: Record<string, SessionMessage>; nextSeq: number } | undefined
  >;
};

/** Minimal session surface the lifecycle tools need (implemented by `SessionManager`). */
export interface PhoenixSessionsApi {
  list(): Promise<SessionRecord[]>;
  spawn(input: {
    task: string;
    title?: string;
    slug?: string;
    persona?: string;
    budgetTokens?: number;
    usdBudget?: number;
    maxTurns?: number;
    /** Skips the staging write lease so several read-only workers run at once (#101). */
    readOnly?: boolean;
  }): Promise<SessionRecord>;
  spawnWarm(input: {
    task: string;
    budgetTokens?: number;
    usdBudget?: number;
    maxTurns?: number;
  }): Promise<SessionRecord>;
  leaseStatus(): Promise<{ holder: string | null; expiresAt: number }>;
  breakLease(reason?: string): Promise<{ released: string | null }>;
  pruneSessions(options?: { dryRun?: boolean }): Promise<{
    plan: { archive: string[]; delete: string[]; protected: string[] };
    applied: boolean;
  }>;
  steer(
    key: string,
    message: string,
    fromConversationId?: ConversationId,
  ): Promise<{ ok: boolean; error?: string }>;
  /** Resume a session that stopped at its tool-round cap (#141). */
  continue(
    key: string,
  ): Promise<{ ok: true; record: SessionRecord } | { ok: false; error: string }>;
  /** Send a durable message from the caller's session to another (#128). */
  sendMessage(
    input: {
      fromConversationId: ConversationId;
      to: string;
      body: string;
      replyWithinMs?: number;
    },
    io?: SessionIo,
  ): Promise<
    | { ok: true; id: string; to: string; hops: number; reply: string | null }
    | { ok: false; error: string }
  >;
  /** Read messages addressed to the caller's session (#128). */
  readInbox(
    input: {
      conversationId: ConversationId;
      since?: number;
    },
    io?: SessionIo,
  ): Promise<{
    key: string | null;
    messages: {
      id: string;
      from: string;
      to: string;
      body: string;
      hops: number;
      createdAt: number;
    }[];
  }>;
  close(key: string, options?: { reason?: string }): Promise<{ ok: boolean; error?: string }>;
}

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

interface CommandCheckResult {
  name: string;
  ok: boolean;
  output: string;
}

async function runCheck(
  name: string,
  command: string,
  args: string[],
  cwd: string,
): Promise<CommandCheckResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      cwd,
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const combined = `${stdout}${stderr}`.trim();
    return { name, ok: true, output: combined || "OK" };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    const combined = `${err.stdout ?? ""}\n${err.stderr ?? ""}`.trim();
    return {
      name,
      ok: false,
      output: combined || err.message || "Command failed",
    };
  }
}

export async function runStagingPreflight(stagingDir: string): Promise<{
  ok: boolean;
  checks: CommandCheckResult[];
}> {
  const isWorkspaceSlot = existsSync(join(stagingDir, "pnpm-workspace.yaml"));

  // #117: the three checks are independent processes; running them one after another made a
  // preflight cost the sum of three toolchain runs instead of the slowest one.
  const specs: Array<{ name: string; args: string[] }> = isWorkspaceSlot
    ? [
        { name: "tsc (TypeScript 7)", args: ["-r", "typecheck"] },
        { name: "oxlint", args: ["exec", "oxlint", "packages"] },
        { name: "oxfmt", args: ["exec", "oxfmt", "--check", "packages"] },
      ]
    : [
        { name: "tsc (TypeScript 7)", args: ["exec", "tsc", "--noEmit"] },
        { name: "oxlint", args: ["exec", "oxlint", "src"] },
        { name: "oxfmt", args: ["exec", "oxfmt", "--check", "src"] },
      ];

  const checks = await Promise.all(
    specs.map((spec) => runCheck(spec.name, "pnpm", spec.args, stagingDir)),
  );

  return {
    ok: checks.every((check) => check.ok),
    checks,
  };
}

export function syncLiveToStaging(liveDir: string, stagingDir: string): { copied: string[] } {
  const resolvedLive = resolve(liveDir);
  const resolvedStaging = resolve(stagingDir);
  if (resolvedLive === resolvedStaging) {
    return { copied: [] };
  }

  mkdirSync(resolvedStaging, { recursive: true });
  const copied: string[] = [];

  if (existsSync(join(resolvedLive, "packages"))) {
    for (const rootEntry of [
      "package.json",
      "pnpm-workspace.yaml",
      "tsconfig.base.json",
      ".oxlintrc.json",
      ".oxfmtrc.json",
    ]) {
      const from = join(resolvedLive, rootEntry);
      const to = join(resolvedStaging, rootEntry);
      if (!existsSync(from)) continue;
      cpSync(from, to);
      copied.push(rootEntry);
    }

    for (const pkg of ["core", "channel-telegram", "agent"]) {
      const srcPkg = join(resolvedLive, "packages", pkg);
      const dstPkg = join(resolvedStaging, "packages", pkg);
      if (!existsSync(srcPkg)) continue;
      mkdirSync(dstPkg, { recursive: true });
      for (const entry of ["src", "package.json", "tsconfig.json"]) {
        const from = join(srcPkg, entry);
        const to = join(dstPkg, entry);
        if (!existsSync(from)) continue;
        rmSync(to, { recursive: true, force: true });
        cpSync(from, to, { recursive: true });
        copied.push(`packages/${pkg}/${entry}`);
      }
    }
    return { copied };
  }

  const entriesToSync = ["src", "package.json", "tsconfig.json"];
  for (const entry of entriesToSync) {
    const from = join(resolvedLive, entry);
    const to = join(resolvedStaging, entry);
    if (!existsSync(from)) continue;
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true });
    copied.push(entry);
  }

  return { copied };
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
  const ipc = getIpcPaths(options.dataDir);
  const targetSlot = oppositeSlot(options.slot);

  const phoenixStatus = defineTool({
    name: "phoenix_status",
    description:
      "Inspect the current pi-phoenix runtime: active slot, staging slot, deployment generation, last known good slot, and code drift between the live slot, the image template and origin/main.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      const deployState = readJsonIfExists<DeployState>(ipc.deployStatePath);
      const report = await buildDeployReport({
        dataDir: options.dataDir,
        slot: options.slot,
        generation: options.generation,
        liveDir: options.liveDir,
        stagingDir: options.stagingDir,
        ...(options.workspaceDir !== undefined ? { workspaceDir: options.workspaceDir } : {}),
        historyLimit: 3,
      });
      const status = {
        activeSlot: options.slot,
        stagingSlot: targetSlot,
        generation: options.generation,
        liveDir: options.liveDir,
        stagingDir: options.stagingDir,
        personasDir: options.personaManager.getPersonasDir(),
        personas: options.personaManager.listPersonas(),
        deployState: deployState ?? null,
        hotZone: options.hotZoneStatus?.() ?? null,
        deploy: {
          imageRoot: report.imageRoot,
          originMain: report.originMain.commit,
          slotVsImage: report.slotVsImage?.equal ?? null,
          imageVsOrigin: report.imageVsOrigin?.equal ?? null,
          warnings: report.warnings,
          recentEvents: report.history,
        },
      };
      return {
        output: [{ type: "text", text: JSON.stringify(status, null, 2) }],
      };
    },
  });

  const phoenixSyncStaging = defineTool({
    name: "phoenix_sync_staging",
    description:
      "Sync the currently running live slot source files into the inactive staging slot so you can safely edit them.",
    parameters: obj({}),
    execute: async () => {
      const result = syncLiveToStaging(options.liveDir, options.stagingDir);
      return {
        output: [
          {
            type: "text",
            text:
              result.copied.length === 0
                ? "Running in single-directory dev mode (liveDir === stagingDir); no sync needed."
                : `Synced ${result.copied.join(", ")} from ${options.slot} (${options.liveDir}) to ${targetSlot} (${options.stagingDir}).`,
          },
        ],
      };
    },
  });

  const phoenixPreflight = defineTool({
    name: "phoenix_preflight",
    description:
      "Run TypeScript 7 typechecking (tsc --noEmit), oxlint, and oxfmt --check on the staging slot before requesting a swap. Covers packages/{core,channel-telegram,agent}/src only — a slot contains no test directories and no packages/watchdog, so test-suite and watchdog type errors surface in CI, not here (#63).",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      const result = await runStagingPreflight(options.stagingDir);
      const summary = result.checks
        .map((c) => `[${c.ok ? "PASS" : "FAIL"}] ${c.name}\n${c.output}`)
        .join("\n\n");
      return {
        output: [{ type: "text", text: summary }],
        isError: !result.ok,
      };
    },
  });

  const phoenixRequestSwap = defineTool({
    name: "phoenix_request_swap",
    description:
      "Validate the staging slot and signal the Watchdog to atomically swap to it and restart. Never replays on resume.",
    parameters: obj({
      reason: str({ description: "Short human-readable summary of the change being deployed." }),
      skipPreflight: opt(
        bool({
          description: "Skip preflight checks (only for testing rollback recovery; default false).",
        }),
      ),
    }),
    execute: async (args) => {
      if (!args.skipPreflight) {
        const preflight = await runStagingPreflight(options.stagingDir);
        if (!preflight.ok) {
          const failures = preflight.checks
            .filter((c) => !c.ok)
            .map((c) => `[FAIL] ${c.name}\n${c.output}`)
            .join("\n\n");
          return {
            output: [
              {
                type: "text",
                text: `Swap aborted — staging preflight failed. Fix these issues and retry:\n\n${failures}`,
              },
            ],
            isError: true,
          };
        }
      }

      const flag: RestartFlagPayload = {
        targetSlot,
        reason: args.reason,
        requestedAt: Date.now(),
      };
      writeJsonAtomic(ipc.restartFlagPath, flag);
      options.onSwapRequested(flag);

      return {
        output: [
          {
            type: "text",
            text: `Swap requested to slot "${targetSlot}" (${args.reason}). Shutting down cleanly so Watchdog can activate the new slot.`,
          },
        ],
        control: { terminate: true },
      };
    },
  });

  const brokerDir = options.brokerDir ?? resolve(options.dataDir, "../broker");
  const phoenixRequestRebuild = defineTool({
    name: "phoenix_request_rebuild",
    description:
      "Request a host-side Docker image rebuild and container redeploy from a pushed git ref/SHA (requires owner Telegram approval and separate host authorization). Use only for changes outside packages/agent (such as watchdog, Dockerfile, or deploy scripts).",
    parameters: obj({
      ref: str({
        description:
          'Allowlisted git ref or commit SHA on origin (e.g. "main" or a 40-char commit SHA).',
      }),
      reason: str({ description: "Concise explanation of why a container rebuild is needed." }),
      resyncSlots: opt(
        bool({
          description:
            "Stage and try an agent slot from the new image while preserving the previous slot (default true).",
        }),
      ),
    }),
    execute: async (args) => {
      const ref = args.ref.trim();
      if (!isValidGitRef(ref)) {
        return {
          output: [
            {
              type: "text",
              text: `Invalid git ref "${args.ref}". Must match ^[a-zA-Z0-9._/-]{1,80}$ without "..", leading "-", or ".lock".`,
            },
          ],
          isError: true,
        };
      }

      // One writer for the request file: /rebuild and phoenix_request_rebuild must produce the
      // same digest the host broker is asked to approve (#121).
      const { request, path: requestPath } = writeRebuildRequest(brokerDir, {
        ref,
        reason: args.reason.trim() || "Agent-requested container rebuild",
        resyncSlots: args.resyncSlots ?? true,
        slot: options.slot,
        generation: options.generation,
      });

      return {
        output: [
          {
            type: "text",
            text: `Rebuild request "${request.id}" queued at ${requestPath} (ref=${request.ref}, resyncSlots=${String(request.resyncSlots)}). The request stays pending until the owner authorizes it on the host. The broker then validates it, rebuilds, verifies agent readiness, and reports the result on boot.`,
          },
        ],
      };
    },
  });

  const sessionsApi: PhoenixSessionsApi | undefined = options.sessions;

  const phoenixSessions = defineTool({
    name: "phoenix_sessions",
    description:
      "List sessions (subagents) tracked in the durable session store: key, state, kind, model, last summary.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      if (sessionsApi === undefined) {
        return { output: [{ type: "text", text: "Sessions are not available in this build." }] };
      }
      const [sessions, lease] = await Promise.all([sessionsApi.list(), sessionsApi.leaseStatus()]);
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify({ lease, sessions }, null, 2),
          },
        ],
      };
    },
  });

  const subagentSpawn = defineTool({
    name: "subagent_spawn",
    description:
      "Spawn a background subagent session (its own conversation) with a self-contained task. Returns immediately with the session key — never blocks the current turn. Subagents cannot swap or rebuild the container; reports arrive as follow-up turns.",
    parameters: obj({
      task: str({
        description:
          "Self-contained task for the subagent. It does not see this conversation, so include paths, SHAs and the definition of done.",
      }),
      title: opt(str({ description: "Short human-readable title (also the key slug source)." })),
      slug: opt(str({ description: "Explicit key slug (agent:main:subagent-<slug>)." })),
      persona: opt(
        str({ description: "Persona name for the subagent (defaults to the main persona)." }),
      ),
      budgetTokens: opt(int({ description: "Hard token budget for this session.", minimum: 0 })),
      usdBudget: opt(
        num({
          description: "Hard USD budget (ignored when the provider reports no cost).",
          minimum: 0,
        }),
      ),
      maxTurns: opt(
        int({
          description:
            "Maximum tool rounds (one model call plus the tools it runs) in a single run — not runs, and not tool calls. Default: no cap, so use budgetTokens/usdBudget to bound cost. A run that reaches it stops resumable (`subagent_continue`) rather than failing.",
          minimum: 1,
        }),
      ),
      warm: opt(
        bool({
          description:
            "Reuse the warm worker conversation (agent:main:subagent-worker) instead of creating a new session — cheaper, but serial.",
        }),
      ),
      readOnly: opt(
        bool({
          description:
            "The task never writes to the staging slot (reviews, research, lookups). Read-only sessions skip the global write lease, so they run in parallel instead of queueing, and their conversation is created without `write`/`edit`; `bash` stays, and can still write. Do not set it for tasks that edit files or request a swap.",
        }),
      ),
    }),
    execute: async (args) => {
      if (sessionsApi === undefined) {
        return { output: [{ type: "text", text: "Sessions are not available in this build." }] };
      }
      const task = args.task.trim();
      if (task === "") {
        return {
          output: [{ type: "text", text: "A task description is required." }],
          isError: true,
        };
      }
      try {
        if (args.warm === true) {
          const warm = await sessionsApi.spawnWarm({
            task,
            ...(args.budgetTokens !== undefined ? { budgetTokens: args.budgetTokens } : {}),
            ...(args.usdBudget !== undefined ? { usdBudget: args.usdBudget } : {}),
            ...(args.maxTurns !== undefined ? { maxTurns: args.maxTurns } : {}),
          });
          return {
            output: [
              {
                type: "text",
                text: `Reused the warm worker ${warm.key} (conversation #${String(warm.conversationId)}, state=${warm.state}).`,
              },
            ],
          };
        }
        const record = await sessionsApi.spawn({
          task,
          ...(args.title !== undefined && args.title.trim() !== ""
            ? { title: args.title.trim() }
            : {}),
          ...(args.slug !== undefined && args.slug.trim() !== "" ? { slug: args.slug.trim() } : {}),
          ...(args.persona !== undefined && args.persona.trim() !== ""
            ? { persona: args.persona.trim() }
            : {}),
          ...(args.budgetTokens !== undefined ? { budgetTokens: args.budgetTokens } : {}),
          ...(args.usdBudget !== undefined ? { usdBudget: args.usdBudget } : {}),
          ...(args.maxTurns !== undefined ? { maxTurns: args.maxTurns } : {}),
          ...(args.readOnly === true ? { readOnly: true } : {}),
        });
        return {
          output: [
            {
              type: "text",
              text: `Spawned ${record.key} (conversation #${String(record.conversationId)}, state=${record.state}). Use phoenix_sessions to watch it, subagent_steer to correct it, or subagent_continue if it pauses at its round cap.`,
            },
          ],
        };
      } catch (error) {
        return {
          output: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        };
      }
    },
  });

  const subagentSteer = defineTool({
    name: "subagent_steer",
    description:
      "Correct a running subagent session (whenBusy: steer). Fails if the session is idle, unknown or not addressable from here; use session_send to leave a message for an idle session instead. A steering message from a child arrives attributed to that child, never as owner input.",
    parameters: obj({
      key: str({ description: "Session key, e.g. agent:main:subagent-worker." }),
      message: str({ description: "What the subagent should do differently." }),
    }),
    execute: async (args, api) => {
      if (sessionsApi === undefined) {
        return { output: [{ type: "text", text: "Sessions are not available in this build." }] };
      }
      // The caller's conversation decides the provenance (#128 review P0): a child may steer a
      // sibling, but its words arrive as a subagent message, never as an unmarked owner turn.
      const result = await sessionsApi.steer(args.key.trim(), args.message, api.conversationId);
      return {
        output: [
          {
            type: "text",
            text: result.ok
              ? `Steered ${args.key.trim()}.`
              : `Could not steer ${args.key.trim()}: ${result.error ?? "unknown error"}`,
          },
        ],
        isError: !result.ok,
      };
    },
  });

  const subagentContinue = defineTool({
    name: "subagent_continue",
    description:
      "Resume a subagent session that stopped at its tool-round cap (#141): starts a fresh run on the context the capped run left behind, with a new round window. Reports as `paused (resumable)` and names this tool. Refuses when the session is not continuable, its durable task can still settle, a budget is exhausted, the staging lease is held by another session, or the concurrency cap is reached. Owner-only.",
    parameters: obj({
      key: str({
        description:
          "Session key of a paused session, e.g. agent:main:subagent-batch4-perf (phoenix_sessions lists `continuable`).",
      }),
    }),
    execute: async (args) => {
      if (sessionsApi === undefined) {
        return { output: [{ type: "text", text: "Sessions are not available in this build." }] };
      }
      const key = args.key.trim();
      const result = await sessionsApi.continue(key);
      if (!result.ok) {
        return {
          output: [{ type: "text", text: `Could not continue ${key}: ${result.error}` }],
          isError: true,
        };
      }
      return {
        output: [
          {
            type: "text",
            text: `Resumed ${result.record.key} (state=${result.record.state}, run ${String(result.record.turns + 1)}). The report arrives as a follow-up turn.`,
          },
        ],
      };
    },
  });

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

  const subagentLeaseBreak = defineTool({
    name: "subagent_lease_break",
    description:
      "Clear the staging write lease when its holder is wedged (parked at a turn boundary or dead). Records the reason on the previous holder. Use sparingly: a live holder should finish on its own when the foreground turn yields.",
    parameters: obj({
      reason: opt(str({ description: "Why the lease is being cleared (recorded on the holder)." })),
    }),
    execute: async (args) => {
      if (sessionsApi === undefined) {
        return { output: [{ type: "text", text: "Sessions are not available in this build." }] };
      }
      const reason = args.reason?.trim() || "force-released by operator";
      const result = await sessionsApi.breakLease(reason);
      return {
        output: [
          {
            type: "text",
            text:
              result.released === null
                ? "No staging lease is held."
                : `Cleared the staging lease held by ${result.released} (${reason}).`,
          },
        ],
      };
    },
  });

  const subagentPrune = defineTool({
    name: "subagent_prune",
    description:
      "Apply the session retention policy (archiveAfterDays / deleteAfterDays / maxSessions from phoenix.config.json, main and the warm worker are always protected). Use dryRun to see the plan without touching anything.",
    parameters: obj({
      dryRun: opt(bool({ description: "Only report the plan; change nothing (default false)." })),
    }),
    replay: "safe",
    execute: async (args) => {
      if (sessionsApi === undefined) {
        return { output: [{ type: "text", text: "Sessions are not available in this build." }] };
      }
      const result = await sessionsApi.pruneSessions({ dryRun: args.dryRun === true });
      const verb = result.applied ? "Pruned" : "Dry run (nothing changed)";
      return {
        output: [
          {
            type: "text",
            text: [
              `${verb}:`,
              `  archive: ${result.plan.archive.join(", ") || "(none)"}`,
              `  delete: ${result.plan.delete.join(", ") || "(none)"}`,
              `  protected: ${String(result.plan.protected.length)}`,
            ].join("\n"),
          },
        ],
      };
    },
  });

  const subagentClose = defineTool({
    name: "subagent_close",
    description:
      "Abort a subagent session and mark it done in the store. The main session cannot be closed.",
    parameters: obj({
      key: str({ description: "Session key to close." }),
      reason: opt(str({ description: "Short reason recorded as the session summary." })),
    }),
    execute: async (args) => {
      if (sessionsApi === undefined) {
        return { output: [{ type: "text", text: "Sessions are not available in this build." }] };
      }
      const reason = args.reason?.trim() ?? "";
      const result = await sessionsApi.close(args.key.trim(), reason === "" ? {} : { reason });
      return {
        output: [
          {
            type: "text",
            text: result.ok
              ? `Closed ${args.key.trim()}.`
              : `Could not close ${args.key.trim()}: ${result.error ?? "unknown error"}`,
          },
        ],
        isError: !result.ok,
      };
    },
  });

  const phoenixQueueWakeup = defineTool({
    name: "phoenix_queue_wakeup",
    description:
      "Queue a turn to run automatically after the next restart/boot (survives Blue/Green swaps, self-restarts and container redeploys). Use it to finish work that a restart interrupts, e.g. verify a deploy you just requested. The queued prompt runs as the owner conversation once the watchdog reports healthy, then the queue file is deleted.",
    parameters: obj({
      prompt: str({
        description:
          "Self-contained instruction to run on boot. It will not see the current turn's context, so name files, SHAs and expectations explicitly.",
      }),
      reason: opt(str({ description: "Short label shown in the boot notification." })),
      delaySeconds: opt(
        int({
          description: "Optional delay after boot (0-3600) before the turn runs.",
          minimum: 0,
          maximum: 3600,
        }),
      ),
    }),
    execute: async (args) => {
      const promptText = args.prompt.trim();
      if (promptText === "") {
        return {
          output: [{ type: "text", text: "A non-empty prompt is required." }],
          isError: true,
        };
      }
      const notice: WakeupNotice = {
        prompt: promptText,
        requestedAt: Date.now(),
        requestedBy: `${options.slot}/gen${options.generation}`,
        ...(args.reason !== undefined && args.reason.trim() !== ""
          ? { reason: args.reason.trim() }
          : {}),
        ...(args.delaySeconds !== undefined && args.delaySeconds > 0
          ? { delaySeconds: args.delaySeconds }
          : {}),
      };
      writeJsonAtomic(ipc.wakeupNoticePath, notice);
      const delay =
        notice.delaySeconds !== undefined ? ` after ${String(notice.delaySeconds)}s` : " on boot";
      return {
        output: [
          {
            type: "text",
            text: `Wake-up queued at ${ipc.wakeupNoticePath}${delay}${notice.reason !== undefined ? ` (${notice.reason})` : ""}. It runs once the next boot reports healthy, then the file is deleted.`,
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
