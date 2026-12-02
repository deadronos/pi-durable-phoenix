import {
  DEFAULT_SESSION_SUPERVISOR,
  sessionIsWedged,
  type SessionSupervisorConfig,
} from "@pi-phoenix/core";

/** One `/agents` row, as the runtime reports it. */
export interface SessionSummaryPayload {
  key: string;
  state: string;
  phase: string | null;
  kind: string;
  title: string;
  model: { provider: string; modelId: string } | null;
  updatedAt: number;
  lastSummary: string | null;
  lastError: string | null;
  /** Accounting, so `/agents` answers "did it do anything?" without opening the dashboard (#101). */
  turns?: number;
  usedTokens?: number;
  costUsd?: number;
  readOnly?: boolean;
  /** Liveness (#126): last observable activity, in-flight tools and supervisor nudges. */
  lastActivityAt?: number;
  inFlightTools?: number;
  nudges?: number;
  /** A run is in progress right now, so the session is working even when nothing is in flight. */
  liveRun?: boolean;
  /** A `failed` row that stopped at its tool-round cap and can be resumed (#141). */
  continuable?: boolean;
}

/**
 * One block per session for `/agents`: position, kind, model, age, then what the worker has actually
 * done (`turns`, tokens, cost) — the difference between "parked doing nothing" and "ran and failed"
 * was invisible before (#101).
 */
export function formatSessionBlocks(
  sessions: readonly SessionSummaryPayload[],
  now = Date.now(),
  supervisor: SessionSupervisorConfig = DEFAULT_SESSION_SUPERVISOR,
): string[] {
  return sessions.map((session) => {
    const model =
      session.model === null ? "default" : `${session.model.provider}/${session.model.modelId}`;
    const detail = session.lastError ?? session.lastSummary;
    const age = Math.max(0, Math.round((now - session.updatedAt) / 60_000));
    const work: string[] = [];
    if (session.turns !== undefined) work.push(`${String(session.turns)} turn(s)`);
    if (session.usedTokens !== undefined && session.usedTokens > 0) {
      work.push(`${(session.usedTokens / 1_000).toFixed(1)}k tok`);
    }
    if (session.costUsd !== undefined && session.costUsd > 0) {
      work.push(`$${session.costUsd.toFixed(3)}`);
    }
    const kind = session.readOnly === true ? `${session.kind} · read-only` : session.kind;
    const liveness = describeLiveness(session, now, supervisor);
    return [
      `• ${session.key}`,
      `  ${describeSessionPosition(session)} · ${kind} · ${model} · ${String(age)}m ago`,
      work.length > 0 ? `  ${work.join(" · ")}` : null,
      liveness === null ? null : `  ${liveness}`,
      detail === null ? null : `  ${detail.slice(0, 140)}`,
    ]
      .filter((line): line is string => line !== null)
      .join("\n");
  });
}

/**
 * Liveness line for `/agents` (#126): the activity signal the supervisor decides on, so a wedged
 * session is visible before the supervisor reclaims it — `last activity 12m ago`, `nudge 1/2`, and
 * an explicit `wedged` marker once a reclaim is imminent.
 */
function describeLiveness(
  session: SessionSummaryPayload,
  now: number,
  supervisor: SessionSupervisorConfig,
): string | null {
  const lastActivityAt = session.lastActivityAt;
  const idleMs = lastActivityAt === undefined ? 0 : Math.max(0, now - lastActivityAt);
  const parts: string[] = [];
  if (lastActivityAt !== undefined) parts.push(`last activity ${formatIdleAgo(idleMs)} ago`);
  if ((session.inFlightTools ?? 0) > 0) {
    parts.push(`${String(session.inFlightTools)} tool(s) in flight`);
  }
  if ((session.nudges ?? 0) > 0) {
    // The configured cap, not a hardcoded 2 (#126 review P2): `minNudges` is hot-reloadable, and a
    // view that disagrees with the policy is how an operator learns to distrust the view.
    parts.push(`nudge ${String(session.nudges)}/${String(supervisor.minNudges)}`);
  }
  if (sessionIsWedged(session, now, supervisor)) parts.push("⚠️ wedged");
  return parts.length === 0 ? null : parts.join(" · ");
}

function formatIdleAgo(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${String(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${String(hours)}h` : `${String(hours)}h ${String(rest)}m`;
}

/**
 * `/agents` position column. The raw `phase` token leaked internal vocabulary, and a lingering
 * phase on a settled row looked like a live position (#52) — describe it instead.
 */
function describeSessionPosition(session: SessionSummaryPayload): string {
  if (session.state === "running" && session.phase === "awaiting-run") {
    return "running (parked at turn boundary)";
  }
  // #141: a cap stop is not a failure, and the position column is where the owner looks first.
  if (session.state === "interrupted" && session.continuable === true) {
    return "interrupted by restart — resumable (/resume)";
  }
  if (session.state === "failed" && session.continuable === true) {
    return "paused at turn limit — resumable (/resume)";
  }
  return session.phase === null ? session.state : `${session.state} (${session.phase})`;
}
