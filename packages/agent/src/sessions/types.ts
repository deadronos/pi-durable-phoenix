import type { ConversationId, EntryId, Harness, Registry, Tx } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type {
  SessionModelRef,
  SessionRecord,
  SessionSupervisorConfigInput,
} from "@pi-phoenix/core";
import type { createSubagentTask } from "./subagent-task.ts";
import type { SessionMessage } from "./message-policy.ts";
import type { SessionRetentionConfig } from "./state.ts";

export interface SessionManagerOptions {
  harness: Harness;
  registry: Registry;
  /** Durable task that runs a spawned session (see `createSubagentTask`). */
  subagentTask: ReturnType<typeof createSubagentTask>;
  maxConcurrent?: number;
  /** Reads `sessions.retention` from the hot-reloaded config. */
  retention?: () => SessionRetentionConfig;
  /** Absolute token threshold above which an idle worker is compacted (default 20 000). */
  compactionThresholdTokens?: number;
  defaultPersona: string;
  ownerUserId: number;
  defaultModel: SessionModelRef | null;
  /** cwd handed to subagent conversations (normally the staging slot). */
  stagingDir: string;
  /** Injectable clock (tests use a fake one); defaults to `Date.now`. */
  now?: () => number;
  /** Reads `sessions.supervisor` from the hot-reloaded config (#126). */
  supervisor?: () => SessionSupervisorConfigInput | undefined;
  /**
   * Runtime budget defaults, the same ones the durable task's `run` phase falls back to. Needed here
   * so `continueSession` refuses a resume for exactly the reason the run would refuse to start (#141).
   */
  defaultBudgetTokens?: number | null;
  defaultUsdBudget?: number | null;
  /** Append nudge/reclaim events here (defaults to the deploy history next to the data dir). */
  auditPath?: string;
  /** Per-session git worktrees (#158); omitted in builds without a workspace. */
  worktrees?: SessionWorktreesOptions;
}

/** A browser-owned chat: its own conversation, but no durable task and no submission. */
export interface ChatSessionInput {
  title?: string;
  persona?: string;
  model?: SessionModelRef | null;
}

export interface SpawnSessionInput {
  task: string;
  title?: string;
  slug?: string;
  persona?: string;
  model?: SessionModelRef | null;
  budgetTokens?: number;
  usdBudget?: number;
  maxTurns?: number;
  /**
   * The task does not write to the staging slot, so this session skips the global write lease and can
   * run alongside other read-only sessions (#101). Reviews, research and lookups qualify; anything
   * that edits files or requests a swap does not.
   */
  readOnly?: boolean;
  /**
   * Give this session its own git worktree (#158), used as the conversation's cwd.
   *
   * Off by default so nothing changes silently: a review or a research task does not need one, and
   * a spawn without a repository must not fail. A session that writes the repo should set it — the
   * write lease serialises writes but not branch switches or test runs.
   */
  worktree?: boolean;
}

export type SessionIo = {
  commit: <T>(change: (tx: Tx) => T | Promise<T>) => Promise<T>;
  snapshotSessions: () => Promise<Record<string, SessionRecord>>;
  snapshotMessages: () => Promise<
    { messages: Record<string, SessionMessage>; nextSeq: number } | undefined
  >;
};

export type SessionSendResult =
  | { ok: true; id: string; to: string; hops: number; reply: string | null }
  | { ok: false; error: string };

export interface SessionActionResult {
  ok: boolean;
  error?: string;
  /**
   * What happened to this session's worktree (#158), when it had one: whether it was removed, and
   * which paths were discarded if it was removed with uncommitted changes.
   */
  worktree?: { path: string; removed: boolean; discarded: string[]; reason?: string };
}

/** Where per-session git worktrees live (#158). Absent = `worktree: true` is refused, loudly. */
export interface SessionWorktreesOptions {
  /** Parent directory, normally `<workspaceDir>/worktrees`. */
  rootDir: string;
  /** The checkout to branch from; discovered under `workspaceDir` when absent. */
  repoDir?: string;
  /** Discovered as `<workspaceDir>/pi-durable-phoenix` (or `workspaceDir` itself) when unset. */
  workspaceDir?: string;
}

/** `subagent_continue` (#141): a resumed row, or the reason a resume is refused. */
export type SessionContinueResult =
  | { ok: true; record: SessionRecord }
  | { ok: false; error: string };

export interface SubagentTaskDeps {
  /** Reads the assistant text of a settled submission. */
  readAssistantText(
    conversationId: ConversationId,
    entryId: EntryId,
    context: Context,
  ): Promise<string>;
  defaultBudgetTokens: number | null;
  defaultUsdBudget: number | null;
  /** Called after a run settles (compaction/bookkeeping). */
  afterSettled?: (key: string) => Promise<void>;
}

export type SubagentCheckpoint = { phase: "run" } | { phase: "afterRun"; key: string };
