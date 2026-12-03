import {
  isActiveSessionState,
  sessionActivityAt,
  sessionInFlightTools,
  type SessionState,
} from "./session-contract.ts";

/**
 * The shared session-supervisor contract (#126, narrowed in #211).
 *
 * The agent owns the decision policy (`agent/src/sessions/supervisor-policy.ts`). Core keeps the
 * config shape and the one predicate every surface shares, so `/agents`, the Control UI projection
 * and the reclaim cannot disagree about what "wedged" means.
 */
export type SessionSupervisorConfig = {
  enabled: boolean;
  /** How often the supervisor looks at the store. Read at boot. */
  intervalMs: number;
  /** T1: idle longer than this with no in-flight tool earns a nudge. */
  idleNudgeMs: number;
  /** T2: idle longer than this, with `minNudges` sent, earns a reclaim. */
  idleReclaimMs: number;
  /** How many nudges must already have been delivered before a reclaim is allowed. */
  minNudges: number;
};

export const DEFAULT_SESSION_SUPERVISOR: SessionSupervisorConfig = {
  enabled: true,
  intervalMs: 60_000,
  idleNudgeMs: 5 * 60_000,
  idleReclaimMs: 15 * 60_000,
  minNudges: 2,
};

/** Config shape as it appears in `sessions.supervisor` (every key optional). */
export type SessionSupervisorConfigInput = {
  enabled?: boolean | undefined;
  intervalMs?: number | undefined;
  idleNudgeMs?: number | undefined;
  idleReclaimMs?: number | undefined;
  minNudges?: number | undefined;
};

/**
 * Fill the documented defaults. `sessions` is an *excluded* section in `mergeSectionDefaults`, so
 * its consumers apply their own defaults — the #57 lesson: a partial section must degrade to sane
 * behaviour, never to "the feature is off and nobody notices".
 */
export function resolveSessionSupervisorConfig(
  input: SessionSupervisorConfigInput | undefined,
): SessionSupervisorConfig {
  const base = DEFAULT_SESSION_SUPERVISOR;
  const idleNudgeMs = Math.max(1_000, input?.idleNudgeMs ?? base.idleNudgeMs);
  return {
    enabled: input?.enabled ?? base.enabled,
    intervalMs: Math.max(1_000, input?.intervalMs ?? base.intervalMs),
    idleNudgeMs,
    // A reclaim threshold below the nudge threshold would reclaim without ever nudging.
    idleReclaimMs: Math.max(idleNudgeMs, input?.idleReclaimMs ?? base.idleReclaimMs),
    minNudges: Math.max(1, input?.minNudges ?? base.minNudges),
  };
}

/**
 * The fields the wedge badge reads, loosened so the Telegram payload (which carries `kind: string`)
 * can use the same predicate as the record-driven surfaces.
 */
export type WedgeView = {
  kind: string;
  state: string;
  lastActivityAt?: number | undefined;
  updatedAt: number;
  inFlightTools?: number | undefined;
  liveRun?: boolean | undefined;
};

/**
 * Is this session wedged *now*, by the same rule the supervisor reclaims on? One predicate, so the
 * dashboard badge, `/agents` and the reclaim cannot disagree — and `main`/`chat` rows are never
 * reported wedged, because the supervisor never reclaims them (#126 review P2: a `steer` sets any
 * row `running`, and nothing settles `main`, so a wall-clock badge left the owner-facing surface
 * permanently wrong).
 */
export function sessionIsWedged(
  record: WedgeView,
  nowMs: number,
  config: SessionSupervisorConfig = DEFAULT_SESSION_SUPERVISOR,
): boolean {
  if (record.state !== "running" || !isActiveSessionState(record.state as SessionState)) {
    return false;
  }
  if (record.kind === "main" || record.kind === "chat") return false;
  if (sessionInFlightTools(record) > 0) return false;
  if (record.liveRun === true) return false;
  return Math.max(0, nowMs - sessionActivityAt(record)) >= config.idleReclaimMs;
}
