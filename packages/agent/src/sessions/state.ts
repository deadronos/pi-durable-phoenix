import { defineDoc } from "@earendil-works/pi-durable";
import type { SessionPrunePlan, SessionRecord } from "@pi-phoenix/core";

/**
 * The agent-owned durable session state (#211).
 *
 * `SessionsDoc`, the staging lease and the queued owner reports are written only by the operations
 * in this directory, so their definitions live here rather than in `@pi-phoenix/core`. The shared
 * contract that channel and dashboard consumers need is `core/src/session-contract.ts`.
 *
 * Every doc kind/version/scope below is persisted data: changing one is a migration, not a rename.
 */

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

export type SubagentReportStatus = "done" | "failed" | "interrupted";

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
