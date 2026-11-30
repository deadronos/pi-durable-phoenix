import { defineDoc, type ConversationId } from "@earendil-works/pi-durable";

/** Keys follow OpenClaw's `agent:<agent>:<session>` shape so they read the same across tools. */
export const SESSION_AGENT = "main";
export const MAIN_SESSION_KEY = "agent:main:main";
export const WORKER_SESSION_KEY = "agent:main:subagent-worker";

const KEY_PATTERN = /^agent:([a-z0-9][a-z0-9-]{0,31}):([a-z0-9][a-z0-9-]{0,47})$/;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

export type SessionKind = "main" | "worker" | "task";
export type SessionState = "idle" | "running" | "waiting" | "done" | "failed";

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
  /** Accounting written after each settled run. */
  usedTokens: number;
  costUsd: number;
  /** False when the provider reports no pricing (cost stays 0) — budgets must not fail then. */
  costKnown: boolean;
  turns: number;
};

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
