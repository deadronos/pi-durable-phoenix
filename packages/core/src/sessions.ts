import { defineDoc, type ConversationId } from "@earendil-works/pi-durable";

/** Keys follow OpenClaw's `agent:<agent>:<session>` shape so they read the same across tools. */
export const SESSION_AGENT = "main";
export const MAIN_SESSION_KEY = "agent:main:main";
export const WORKER_SESSION_KEY = "agent:main:subagent-worker";

const KEY_PATTERN = /^agent:([a-z0-9][a-z0-9-]{0,31}):([a-z0-9][a-z0-9-]{0,47})$/;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

export type SessionKind = "main" | "worker" | "task" | "chat";
export type SessionState = "idle" | "running" | "waiting" | "done" | "failed" | "archived";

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

/** One row of the durable session store (`SessionsDoc`). */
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
   * Read-only sessions skip the global staging write lease (sessions.ts), which is what lets several
   * of them run at once: the lease exists to stop two *writers* colliding, and reviews/research never
   * write. The assertion is by the caller and cannot be fully enforced — `bash` can write anything —
   * so a read-only worker that writes anyway loses the protection the lease would have given it.
   */
  readOnly?: boolean;
  /**
   * The row stopped because a run reached its tool-round cap (#141) — the run's work is in the
   * conversation and `subagent_continue` can start a fresh run on its boundary.
   *
   * Deliberately a *flag* on a `failed` row, not a new `SessionState`: `failed` is terminal for both
   * supervisor predicates (the tick only looks at `running`, the boot sweep only at active rows), so
   * a paused session is **not executing** and **not swept away** — which is exactly what a resumable
   * row must be. A new state value would also be rejected by validators baked into the running
   * dashboard image (`validSession` enums), which drops the whole snapshot rather than one row.
   * Read it through `sessionIsContinuable()`.
   */
  continuable?: boolean;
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

export const SessionsDoc = defineDoc<{
  sessions: Record<string, SessionRecord>;
  nextSeq: number;
}>({
  kind: "phoenix.sessions",
  version: 1,
  scope: "session",
  initial: () => ({ sessions: {}, nextSeq: 1 }),
  checkpointWhen: () => false,
});

/** Busy states: the only ones where a `phase` means anything. */
export function isActiveSessionState(state: SessionState): boolean {
  return state === "running" || state === "waiting";
}

/**
 * Can `subagent_continue` resume this row (#141)?
 *
 * One rule, used by the manager, the tool and every surface that labels a session, so a paused row
 * can never be offered as resumable by one reader and refused by another. `failed` is required: any
 * later transition (a continue, a close, a prune) clears the flag or changes the state.
 */
export function sessionIsContinuable(
  record: Pick<SessionRecord, "state" | "continuable">,
): boolean {
  return record.state === "failed" && record.continuable === true;
}

/** Settled states: no further transitions expect a parked position. */
export function isTerminalSessionState(state: SessionState): boolean {
  return state === "done" || state === "failed" || state === "archived";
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

export type SubagentReportStatus = "done" | "failed";

/** One finished subagent run, queued for delivery into the main session. */
export type SubagentReport = {
  id: string;
  key: string;
  status: SubagentReportStatus;
  summary: string;
  createdAt: number;
  deliveredAt: number | null;
  /**
   * The run stopped at its tool-round cap and can be resumed (#141). The status stays `failed` so a
   * stored report written by an older runtime reads the same, but the owner-facing line says
   * "paused", and the next line names the tool that continues it.
   */
  continuable?: boolean;
};

export const SubagentReportsDoc = defineDoc<{ reports: Record<string, SubagentReport> }>({
  kind: "phoenix.subagent_reports",
  version: 1,
  scope: "session",
  initial: () => ({ reports: {} }),
  checkpointWhen: () => false,
});

/** Single-writer lease on the staging slot, so two workers cannot clobber each other. */
export type SessionLease = {
  holder: string | null;
  acquiredAt: number;
  expiresAt: number;
  renewedAt: number;
};

export const SessionLeaseDoc = defineDoc<{ lease: SessionLease }>({
  kind: "phoenix.session_lease",
  version: 1,
  scope: "session",
  initial: () => ({ lease: { holder: null, acquiredAt: 0, expiresAt: 0, renewedAt: 0 } }),
  checkpointWhen: () => false,
});

export type LeaseResult = { ok: true } | { ok: false; holder: string; expiresAt: number };

/** Pure lease decision, so both the manager and tests share one rule. */
export function decideLease(lease: SessionLease, key: string, nowMs: number): LeaseResult {
  if (lease.holder === null || lease.holder === key || lease.expiresAt <= nowMs)
    return { ok: true };
  return { ok: false, holder: lease.holder, expiresAt: lease.expiresAt };
}

export type SessionRetentionConfig = {
  archiveAfterDays: number;
  deleteAfterDays: number;
  maxSessions: number;
  /** Glob-ish key patterns that are never pruned, e.g. `agent:main:*`. */
  keep: string[];
};

export const DEFAULT_SESSION_RETENTION: SessionRetentionConfig = {
  archiveAfterDays: 14,
  deleteAfterDays: 90,
  maxSessions: 100,
  keep: ["agent:main:main", "agent:main:subagent-worker"],
};

export type SessionPrunePlan = {
  archive: string[];
  delete: string[];
  /** Sessions excluded because they are active, protected by `keep`, or system-owned. */
  protected: string[];
};

const DAY_MS = 86_400_000;

/** Compiled keep-patterns by source string: `planSessionPrune()` runs on every `/agents` tick. */
const keepPatternCache = new Map<string, RegExp>();
const KEEP_PATTERN_CACHE_LIMIT = 64;

function matchesKeepPattern(key: string, pattern: string): boolean {
  let regex = keepPatternCache.get(pattern);
  if (regex === undefined) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
    regex = new RegExp(`^${escaped}$`);
    if (keepPatternCache.size >= KEEP_PATTERN_CACHE_LIMIT) {
      const oldest = keepPatternCache.keys().next();
      if (!oldest.done) keepPatternCache.delete(oldest.value);
    }
    keepPatternCache.set(pattern, regex);
  }
  return regex.test(key);
}

/** Pure retention decision, shared by the manager and its tests. */
export function planSessionPrune(
  sessions: Record<string, SessionRecord>,
  nowMs: number,
  config: SessionRetentionConfig = DEFAULT_SESSION_RETENTION,
): SessionPrunePlan {
  const archive: string[] = [];
  const del: string[] = [];
  const kept: string[] = [];

  const candidates: SessionRecord[] = [];
  for (const record of Object.values(sessions)) {
    const isSystem = record.kind === "main" || record.kind === "worker";
    const isActive = record.state === "running" || record.state === "waiting";
    const isKept = config.keep.some((pattern) => matchesKeepPattern(record.key, pattern));
    if (isSystem || isActive || isKept) {
      kept.push(record.key);
      continue;
    }
    candidates.push(record);
  }

  for (const record of candidates) {
    const ageDays = (nowMs - record.updatedAt) / DAY_MS;
    if (record.state === "archived") {
      if (ageDays >= config.deleteAfterDays) del.push(record.key);
      continue;
    }
    if (ageDays >= config.archiveAfterDays) archive.push(record.key);
  }

  // Size gate: keep at most `maxSessions` non-protected sessions, oldest first.
  const remaining = candidates.filter(
    (record) => !archive.includes(record.key) && !del.includes(record.key),
  );
  const overflow = remaining.length + archive.length - config.maxSessions;
  if (overflow > 0) {
    const oldest = remaining.toSorted((a, b) => a.updatedAt - b.updatedAt).slice(0, overflow);
    for (const record of oldest) {
      if (record.state === "archived") del.push(record.key);
      else archive.push(record.key);
    }
  }

  return { archive, delete: del, protected: kept };
}

export function formatSessionPrunePlan(plan: SessionPrunePlan): string {
  const lines = [
    `archive: ${plan.archive.length === 0 ? "(none)" : plan.archive.join(", ")}`,
    `delete: ${plan.delete.length === 0 ? "(none)" : plan.delete.join(", ")}`,
    `protected: ${String(plan.protected.length)} session(s)`,
  ];
  return lines.join("\n");
}
