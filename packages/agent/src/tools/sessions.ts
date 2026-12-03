import { type ConversationId, defineTool } from "@earendil-works/pi-durable";
import { bool, int, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { SessionRecord } from "@pi-phoenix/core";
import type { SessionIo } from "../sessions.ts";

/**
 * Session bookkeeping surface a tool commits through (implemented by `SessionManager`).
 *
 * Declared next to the manager in `../sessions.ts` and re-exported here, because this module owns
 * the tool-facing session API that takes it. It used to be a second, verbatim copy (#122).
 */
export type { SessionIo } from "../sessions.ts";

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
    /** Give the session its own git worktree and run it there (#158). */
    worktree?: boolean;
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
  close(
    key: string,
    options?: { reason?: string },
  ): Promise<{
    ok: boolean;
    error?: string;
    worktree?: { path: string; removed: boolean; discarded: string[]; reason?: string };
  }>;
}

/**
 * What a successful `subagent_close` says about the session's worktree (#158).
 *
 * Silence is not an option here: a forced removal may have discarded uncommitted work, and the one
 * thing worse than the collision this feature fixes is losing that work without a word.
 */
function closeText(
  key: string,
  worktree: { path: string; removed: boolean; discarded: string[]; reason?: string } | undefined,
): string {
  if (worktree === undefined) return `Closed ${key}.`;
  if (!worktree.removed) {
    return `Closed ${key}. Its worktree was kept at ${worktree.path}: ${worktree.reason ?? "it could not be removed"}.`;
  }
  if (worktree.discarded.length > 0) {
    return `Closed ${key} and removed its worktree, DISCARDING uncommitted work in ${String(worktree.discarded.length)} path(s): ${worktree.discarded.slice(0, 5).join(", ")}${worktree.discarded.length > 5 ? ", …" : ""}.`;
  }
  return `Closed ${key} and removed its worktree (${worktree.path}).`;
}

/**
 * The session-control tool set, in registration order: list/watch (`phoenix_sessions`), then the
 * levers that start, correct, resume, stop and prune a worker session.
 */
export function createSessionTools(sessionsApi: PhoenixSessionsApi | undefined) {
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
      "Spawn a background subagent session (its own conversation) with a self-contained task. Returns immediately with the session key — never blocks the current turn. Subagents cannot swap or rebuild the container; reports arrive as follow-up turns, truncated to 4,000 characters — every worker is told this in its brief, so require a file deliverable and a short reply.",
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
      worktree: opt(
        bool({
          description:
            "Give the session its own git worktree under <workspace>/worktrees/<slug> and run it there (default false). Use it for any session that writes a repo: the write lease serialises writes but not branch switches or test runs, so two sessions on one checkout collide. The worktree is removed on close, and kept (and reported) when it still holds uncommitted work.",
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
        if (args.warm === true && args.worktree === true) {
          return {
            output: [
              {
                type: "text",
                text: "The warm worker is one reused conversation, so it cannot hold a per-session worktree. Spawn a fresh session with worktree: true instead.",
              },
            ],
            isError: true,
          };
        }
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
          ...(args.worktree === true ? { worktree: true } : {}),
        });
        return {
          output: [
            {
              type: "text",
              text: `Spawned ${record.key} (conversation #${String(record.conversationId)}, state=${record.state}).${record.worktreePath === undefined ? "" : ` It runs in its own worktree: ${record.worktreePath}.`} Use phoenix_sessions to watch it, subagent_steer to correct it, or subagent_continue if it pauses at its round cap.`,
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
      "Resume a subagent session interrupted by a restart or paused at its tool-round cap. Starts a fresh run on the existing conversation with a new round window. Refuses when the session is not continuable, its durable task can still settle, a budget is exhausted, the staging lease is held by another session, or the concurrency cap is reached. Owner-only.",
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
              ? closeText(args.key.trim(), result.worktree)
              : `Could not close ${args.key.trim()}: ${result.error ?? "unknown error"}`,
          },
        ],
        isError: !result.ok,
      };
    },
  });

  return {
    phoenixSessions,
    subagentSpawn,
    subagentSteer,
    subagentContinue,
    subagentClose,
    subagentPrune,
    subagentLeaseBreak,
  };
}
