import type { ConversationId } from "@earendil-works/pi-durable";

/**
 * The shared session contract (#211).
 *
 * This module is the narrow surface the Telegram channel and the dashboard may depend on: session
 * identity, the row shape they project, the pure state predicates those projections need, and the
 * formatting of a prune plan the agent produced. Durable docs, lease/retention decisions, message
 * guardrails and supervisor decisions live with the agent operations in
 * `packages/agent/src/sessions/`.
 *
 * The watchdog reaches this module only through `control-ui.ts`'s `import type`, which Node's type
 * stripping erases. Keep value imports here dependency-free.
 */

/** Keys follow OpenClaw's `agent:<agent>:<session>` shape so they read the same across tools. */
export const SESSION_AGENT = "main";
export const MAIN_SESSION_KEY = "agent:main:main";
export const WORKER_SESSION_KEY = "agent:main:subagent-worker";

const KEY_PATTERN = /^agent:([a-z0-9][a-z0-9-]{0,31}):([a-z0-9][a-z0-9-]{0,47})$/;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

export type SessionKind = "main" | "worker" | "task" | "chat";
export type SessionState =
  | "idle"
  | "running"
  | "waiting"
  | "done"
  | "failed"
  | "interrupted"
  | "archived";

/**
 * Where a busy session actually is. Background task phases only run when the foreground
 * turn yields, so "running" can mean "parked at the turn boundary" — surface that.
 *
 * Invariant (enforced by `normalizeSessionPhase`): a phase is only meaningful while the
 * session is busy, so `phase !== null` implies `state` is `running` or `waiting`.
 */
export type SessionPhase = "awaiting-run" | null;

export interface SessionKeyParts {
  agent: string;
  session: string;
}

export type SessionModelRef = {
  provider: string;
  modelId: string;
};

/** One row of the durable session store (`SessionsDoc`, owned by the agent). */
export type SessionRecord = {
  key: string;
  conversationId: ConversationId;
  parentKey: string | null;
  kind: SessionKind;
  state: SessionState;
  title: string;
  /** The original task text, so a resumed task can re-submit it. */
  task: string;
  persona: string;
  model: SessionModelRef | null;
  createdAt: number;
  updatedAt: number;
  lastSummary: string | null;
  lastError: string | null;
  /** Hard stops; null = only the global defaults apply. */
  budgetTokens: number | null;
  usdBudget: number | null;
  maxTurns: number | null;
  /** Durable task that drives this session (null for `main`). */
  taskId: string | null;
  /** Parked position of a busy session (null when idle/done). */
  phase: SessionPhase;
  /** When the conversation was last compacted (never overwrites the summary fields). */
  lastCompactedAt: number | null;
  /** Total worker usage at the last confirmed warm-worker compaction. */
  compactedUsageTokens?: number;
  /**
   * "I assert this task does not write to the staging slot."
   *
   * Read-only sessions skip the global staging write lease, which is what lets several of them run
   * at once: the lease exists to stop two *writers* colliding, and reviews/research never write.
   * The assertion is by the caller and cannot be fully enforced — `bash` can write anything — so a
   * read-only worker that writes anyway loses the protection the lease would have given it.
   */
  readOnly?: boolean;
  /** A delegated run can continue from its conversation after a cap stop or restart. */
  continuable?: boolean;
  /**
   * Absolute path of this session's own git worktree (#158), when it was spawned with
   * `worktree: true`. The conversation's cwd is switched to it, so two repo-writing sessions cannot
   * collide on one checkout, and `subagent_close` can tell the owner what it removed — or refused to.
   */
  worktreePath?: string;
  /** Recovery information scoped to the task that was active at restart. */
  restartRecovery?: { taskId: string; at: number; uncertainTools: string[] };
  /** Accounting written after each settled run. */
  usedTokens: number;
  costUsd: number;
  /** False when the provider reports no pricing (cost stays 0) — budgets must not fail then. */
  costKnown: boolean;
  turns: number;
  /**
   * Liveness signal (#126): the last time this session did something observable — a tool started
   * or finished, or the model produced a message. Written far more often than `updatedAt`, which
   * only moves on lifecycle transitions; that is why a wedged session used to look healthy.
   *
   * Optional so rows written before #126 stay readable: read it through `sessionActivityAt()`,
   * which falls back to `updatedAt`.
   */
  lastActivityAt?: number;
  /**
   * Tool calls that have started and not finished yet (#126). The supervisor never nudges while
   * this is above zero: a 900 s `pnpm test` is work, not a hang. Read via `sessionInFlightTools()`.
   */
  inFlightTools?: number;
  /** Nudges the supervisor has delivered to this session since it started (#126). */
  nudges?: number;
  /** When the last nudge went out — one nudge per idle window, so this gates the next one. */
  lastNudgedAt?: number | null;
};

/** `lastActivityAt`, falling back to `updatedAt` for rows written before #126. */
export function sessionActivityAt(
  record: Pick<SessionRecord, "lastActivityAt" | "updatedAt">,
): number {
  return record.lastActivityAt ?? record.updatedAt;
}

/** In-flight tool count of a row written before #126 counts as zero. */
export function sessionInFlightTools(record: Pick<SessionRecord, "inFlightTools">): number {
  return record.inFlightTools ?? 0;
}

/** Busy states: the only ones where a `phase` means anything. */
export function isActiveSessionState(state: SessionState): boolean {
  return state === "running" || state === "waiting";
}

/**
 * Can `subagent_continue` resume this row (#141)?
 *
 * One rule, used by the manager, the tool and every surface that labels a session, so a paused row
 * can never be offered as resumable by one reader and refused by another. Any
 * later transition (a continue, a close, a prune) clears the flag or changes the state.
 */
export function sessionIsContinuable(
  record: Pick<SessionRecord, "state" | "continuable">,
): boolean {
  return (
    (record.state === "failed" || record.state === "interrupted") && record.continuable === true
  );
}

/** Settled states: no further transitions expect a parked position. */
export function isTerminalSessionState(state: SessionState): boolean {
  return state === "done" || state === "failed" || state === "interrupted" || state === "archived";
}

/**
 * Is this conversation one a delegated task runs in — a spawned subagent or the warm worker (#114)?
 *
 * The distinction matters because *every* worker conversation has role `owner`: a subagent, a
 * Control UI chat and a cron job's private conversation are indistinguishable by role alone. Tools
 * that must stay with the main session (memory writes, persona edits) have to ask this question, not
 * "is this the root conversation". `chat` is interactive by definition and is not a subagent; a cron
 * conversation has no session row at all.
 */
export function isDelegatedWorkerConversation(
  sessions: Record<string, SessionRecord> | undefined,
  conversationId: number,
): boolean {
  for (const record of Object.values(sessions ?? {})) {
    if (record.conversationId !== conversationId) continue;
    return record.kind === "task" || record.kind === "worker";
  }
  return false;
}

/**
 * Enforce `phase !== null ⇒ state is busy` on one record.
 *
 * Terminal transitions used to leave the spawn-time `awaiting-run` behind, so `/agents`
 * showed a parked position for finished sessions (#52). Callers run this after any state
 * write; returns true when it had to clear something.
 */
export function normalizeSessionPhase(record: SessionRecord): boolean {
  if (record.phase === null) return false;
  if (isActiveSessionState(record.state)) return false;
  record.phase = null;
  return true;
}

/** Clear stale phases across a whole store (one-shot boot repair). Returns keys touched. */
export function normalizeSessionPhases(sessions: Record<string, SessionRecord>): string[] {
  const repaired: string[] = [];
  for (const [key, record] of Object.entries(sessions)) {
    if (normalizeSessionPhase(record)) repaired.push(key);
  }
  return repaired;
}

export function isSessionSlug(value: string): boolean {
  return SLUG_PATTERN.test(value);
}

export function parseSessionKey(key: string): SessionKeyParts | undefined {
  const match = KEY_PATTERN.exec(key.trim());
  if (match === null) return undefined;
  const agent = match[1];
  const session = match[2];
  if (agent === undefined || session === undefined) return undefined;
  return { agent, session };
}

export function formatSessionKey(agent: string, session: string): string {
  return `agent:${agent}:${session}`;
}

/** `Deploy the staging slot to main` → `deploy-the-staging-slot-to-main` (stable, bounded). */
export function slugifySessionName(text: string, fallback = "task"): string {
  const slug = text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .split("-")
    .filter(Boolean)
    .slice(0, 6)
    .join("-")
    .slice(0, 40);
  if (slug === "") return fallback;
  return isSessionSlug(slug) ? slug : fallback;
}

/** First free key: `subagent-<slug>`, then `subagent-<slug>-2`, `-3`, … */
export function nextSessionKey(
  sessions: Record<string, SessionRecord>,
  agent: string,
  baseName: string,
): string {
  const base = formatSessionKey(agent, `subagent-${baseName}`);
  if (sessions[base] === undefined) return base;
  for (let seq = 2; seq < 1_000; seq += 1) {
    const candidate = formatSessionKey(agent, `subagent-${baseName}-${String(seq)}`);
    if (sessions[candidate] === undefined) return candidate;
  }
  return formatSessionKey(agent, `subagent-${baseName}-${String(Date.now())}`);
}

export function summarizeSession(record: SessionRecord): string {
  const model =
    record.model === null ? "default model" : `${record.model.provider}/${record.model.modelId}`;
  const summary = record.lastError ?? record.lastSummary;
  return [
    record.key,
    `${record.state} · ${record.kind} · ${model}`,
    summary === null ? null : summary.slice(0, 160),
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}

/** What a prune would do; `formatSessionPrunePlan` is the channel-facing rendering of it. */
export type SessionPrunePlan = {
  archive: string[];
  delete: string[];
  /** Sessions excluded because they are active, protected by `keep`, or system-owned. */
  protected: string[];
};

export function formatSessionPrunePlan(plan: SessionPrunePlan): string {
  const lines = [
    `archive: ${plan.archive.length === 0 ? "(none)" : plan.archive.join(", ")}`,
    `delete: ${plan.delete.length === 0 ? "(none)" : plan.delete.join(", ")}`,
    `protected: ${String(plan.protected.length)} session(s)`,
  ];
  return lines.join("\n");
}
