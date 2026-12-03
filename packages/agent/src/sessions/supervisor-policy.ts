import {
  DEFAULT_SESSION_SUPERVISOR,
  isActiveSessionState,
  sessionActivityAt,
  sessionInFlightTools,
  type SessionRecord,
  type SessionSupervisorConfig,
} from "@pi-phoenix/core";

/**
 * Session supervisor decision policy (#126, owned by the agent since #211).
 *
 * Liveness is decided by **activity**, never by settle-based counters: `turns`, `usedTokens` and
 * `costUsd` are written only when a run settles, so they are frozen exactly in the case the
 * supervisor has to detect. `lastActivityAt` moves on every tool start/finish and every model
 * message, and `inFlightTools` says whether the session is inside a call right now — a 900 s
 * `pnpm test` is work, not a hang.
 *
 * The rule is deliberately boring: idle past T1 with no tool in flight → nudge; still idle past T2
 * with the required nudges already sent → reclaim. Both thresholds are config
 * (`sessions.supervisor` in `phoenix.config.json`), hot-reloaded on every tick.
 *
 * The config type, its defaults, and the display predicate `sessionIsWedged` stay in core because
 * the Telegram channel renders the same badge.
 */
export type SupervisorInaction =
  | "disabled"
  | "not-running"
  | "interactive"
  | "in-flight-tool"
  | "live-run"
  | "active"
  | "nudged-recently"
  | "nudges-exhausted";

export type SupervisorAction =
  | { kind: "none"; reason: SupervisorInaction }
  | { kind: "nudge"; idleMs: number; idleMinutes: number }
  | { kind: "reclaim"; idleMs: number; idleMinutes: number; reason: string };

/** `1m` / `12m` / `2h 5m` — used in the reason string, the nudge text and `/agents`. */
export function formatIdleDuration(ms: number): string {
  const totalMinutes = Math.max(0, Math.round(ms / 60_000));
  if (totalMinutes < 60) return `${String(totalMinutes)}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${String(hours)}h` : `${String(hours)}h ${String(minutes)}m`;
}

/** The reason recorded on a reclaimed row and in its report — the same words in both places. */
export function describeWedge(idleMs: number): string {
  return `wedged: idle ${formatIdleDuration(idleMs)}, no in-flight tool, no state change`;
}

/**
 * A row's own fields plus evidence the caller had to look up (#126).
 *
 * `liveRun` is the one signal the record cannot carry on its own: a provider stream, a retry backoff
 * or a deferred poll emits no hook between `beforeRequest` and `afterResponse`, so a run that is
 * *working* looks exactly like a run that is gone for its whole duration. The caller therefore
 * inspects the harness and says whether a run is placed in this session's conversation.
 */
export type SupervisorCandidate = Pick<
  SessionRecord,
  "kind" | "state" | "lastActivityAt" | "updatedAt" | "inFlightTools" | "nudges" | "lastNudgedAt"
> & {
  /** A run is in progress: a placed submission, or this session's durable task invocation runs now. */
  liveRun?: boolean | undefined;
};

/**
 * What the supervisor should do with one session, at `nowMs`. Pure: no store access, no clock, so
 * tests drive it with a fake clock and an injected `inFlightTools` value.
 */
export function decideSupervisorAction(
  record: SupervisorCandidate,
  nowMs: number,
  config: SessionSupervisorConfig = DEFAULT_SESSION_SUPERVISOR,
): SupervisorAction {
  if (!config.enabled) return { kind: "none", reason: "disabled" };
  // Only a session that claims to be running is a candidate; `waiting` sleeps on a lease recheck,
  // and a waiting row orphaned by a restart is the boot sweep's job, not the supervisor's.
  if (record.state !== "running" || !isActiveSessionState(record.state)) {
    return { kind: "none", reason: "not-running" };
  }
  // `main` and browser chats are interactive conversations: a human is watching and there is no
  // report channel to reclaim into. Their `state` is not a claim of background work.
  if (record.kind === "main" || record.kind === "chat") {
    return { kind: "none", reason: "interactive" };
  }
  // The one rule that must never be softened: a tool in flight is work, however long it runs.
  if (sessionInFlightTools(record) > 0) return { kind: "none", reason: "in-flight-tool" };
  // The second: a live run is work, however quiet it is. `noteActivity` only fires at a stream's
  // edges, so a 20-minute reasoning stream would otherwise look idle for its whole length and be
  // reclaimed *while it works* (#126 review P1-1).
  if (record.liveRun === true) return { kind: "none", reason: "live-run" };

  const idleMs = Math.max(0, nowMs - sessionActivityAt(record));
  if (idleMs < config.idleNudgeMs) return { kind: "none", reason: "active" };

  const nudges = record.nudges ?? 0;
  const idleMinutes = Math.round(idleMs / 60_000);
  if (idleMs >= config.idleReclaimMs && nudges >= config.minNudges) {
    return { kind: "reclaim", idleMs, idleMinutes, reason: describeWedge(idleMs) };
  }
  if (nudges >= config.minNudges) return { kind: "none", reason: "nudges-exhausted" };

  // One nudge per T1 window, so a 15-minute idle with T1 = 5m produces exactly two.
  const lastNudgedAt = record.lastNudgedAt ?? null;
  if (lastNudgedAt !== null && nowMs - lastNudgedAt < config.idleNudgeMs) {
    return { kind: "none", reason: "nudged-recently" };
  }
  return { kind: "nudge", idleMs, idleMinutes };
}

/**
 * May this durable task still make progress after a restart?
 *
 * A pi-durable task is durable: `resume()` continues a run the last process left unfinished, and a
 * parked task wakes on its saved signal. So "no driver is attached right now" is **not** evidence
 * that a row is orphaned — that is the whole bug the boot sweep had (#126 review P0-1). Anything
 * short of `terminal` can still be resumed or finalised; only `missing` and `terminal` are proof
 * that nothing will ever settle the row again.
 */
export function taskMayResume(status: DurableTaskStatus): boolean {
  return status !== "missing" && status !== "terminal";
}

/** `missing` covers a row written before #126 with no task, and a task id that no longer exists. */
export type DurableTaskStatus =
  | "missing"
  | "pending"
  | "running"
  | "waiting"
  | "sleeping"
  | "completing"
  | "terminal";

/** What the nudge says. It must be answerable by a session that is parked at the turn boundary. */
export function nudgeText(idleMs: number): string {
  return [
    `[session supervisor] You appear idle: no tool has run for ${formatIdleDuration(idleMs)} and no state change was recorded.`,
    "Report your current state in one short paragraph, then continue or finish the task.",
    "If you are blocked, say what is blocking you — silence is read as a wedge and the session will be reclaimed.",
  ].join("\n");
}
