// This module is imported by `packages/watchdog` (dashboard renderer and control proxy), so it must
// stay free of *value* imports outside node builtins and type-only relative imports — the watchdog
// has to boot and serve the dashboard when the agent's dependency tree is broken. In particular the
// `defineDoc` value import that used to live here is gone: `ControlUiPromptDoc` moved to
// `control-ui-prompt-doc.ts`, which only the agent imports (#139 review).
import type {
  SessionKind,
  SessionModelRef,
  SessionPhase,
  SessionState,
} from "./session-contract.ts";

export const CONTROL_UI_TRANSCRIPT_LIMIT = 50;
export const CONTROL_UI_SOCKET_NAME = "phoenix-control.sock";
export const CONTROL_UI_TITLE_LIMIT = 80;
export const CONTROL_UI_REQUEST_ID_PATTERN = /^[\x21-\x7e]{1,128}$/;

export type ControlUiCapabilities = {
  sessionsRead: boolean;
  transcriptRead: boolean;
  events: boolean;
  prompts: boolean;
  steer: boolean;
  cancel: boolean;
  compact: boolean;
  approvals: boolean;
};

export type ControlUiSession = {
  key: string;
  parentKey: string | null;
  kind: SessionKind;
  state: SessionState;
  phase: SessionPhase;
  title: string;
  model: SessionModelRef | null;
  createdAt: number;
  updatedAt: number;
  lastSummary: string | null;
  lastError: string | null;
  lastCompactedAt: number | null;
  usedTokens: number;
  costUsd: number;
  costKnown: boolean;
  turns: number;
  budgetTokens: number | null;
  usdBudget: number | null;
  maxTurns: number | null;
  /** Liveness (#126): what the supervisor decides on, exposed so the dashboard can show it. */
  lastActivityAt: number;
  inFlightTools: number;
  nudges: number;
  /** True when a running session has been idle past the reclaim window with no tool in flight. */
  wedged: boolean;
  /** A `failed` row that stopped at its tool-round cap and `subagent_continue` can resume (#141). */
  continuable: boolean;
  restartedAt?: number;
  uncertainTools?: string[];
};

export type ControlUiTranscriptEntry = {
  id: string;
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  source: "browser" | "telegram" | "cron" | "subagent" | "unknown";
  timestamp?: number;
  toolName?: string;
};

export type ControlUiTranscriptPage = {
  entries: ControlUiTranscriptEntry[];
  nextBefore: string | null;
};

export type ControlUiSessionSnapshot = { sessions: ControlUiSession[] };

export type ControlUiTranscriptRequest = { limit?: number; before?: string };

/** Composer mode. Rejecting a busy send is a server policy, never a browser choice. */
export type ControlUiPromptMode = "followUp" | "steer";

export type ControlUiPromptRequest = {
  sessionKey: string;
  requestId: string;
  text: string;
  mode: ControlUiPromptMode;
};

export type ControlUiPromptResult = {
  requestId: string;
  sessionKey: string;
  taskId: string;
};

export type ControlUiSessionCreateRequest = { title?: string };

export type ControlUiActionRequest =
  | { action: "abort" }
  | { action: "compact"; instructions?: string }
  | { action: "approve"; requestId: string; allow: boolean; actor: string; reason?: string };

/** One browser prompt admitted into a conversation, kept for dedupe and mirroring. */
export type ControlUiPromptRecord = {
  requestId: string;
  taskId: string;
  sessionKey: string;
  source: "browser" | "telegram";
  /** Prompt text, kept so owner mirrors and retries do not need the conversation. */
  text: string;
  settled: boolean;
  createdAt: number;
  settledAt: number | null;
};

/** Settled prompt records kept for retry dedupe and owner mirroring before the oldest are dropped. */
export const CONTROL_UI_PROMPT_KEEP_SETTLED = 200;
/** Age bound for settled prompt records, so a quiet store still shrinks. */
export const CONTROL_UI_PROMPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

export type ControlUiPromptRetention = { keepSettled: number; maxAgeMs: number };

const PROMPT_RETENTION: ControlUiPromptRetention = {
  keepSettled: CONTROL_UI_PROMPT_KEEP_SETTLED,
  maxAgeMs: CONTROL_UI_PROMPT_MAX_AGE_MS,
};

/**
 * Bound `ControlUiPromptDoc`: an in-flight prompt always stays, a settled one is kept while it is
 * young and while it is among the newest `keepSettled`. Records hold the full prompt and answer
 * bookkeeping, so an unbounded map is a slow leak in SQLite. Returns the pruned request IDs.
 */
export function pruneControlUiPrompts(
  requests: Record<string, ControlUiPromptRecord>,
  now: number,
  retention: ControlUiPromptRetention = PROMPT_RETENTION,
): string[] {
  const settled = Object.values(requests)
    .filter((record) => record.settled)
    .toSorted(
      (a, b) =>
        (b.settledAt ?? b.createdAt) - (a.settledAt ?? a.createdAt) ||
        b.requestId.localeCompare(a.requestId),
    );
  const pruned = settled.filter(
    (record, index) =>
      index >= retention.keepSettled ||
      now - (record.settledAt ?? record.createdAt) > retention.maxAgeMs,
  );
  for (const record of pruned) delete requests[record.requestId];
  return pruned.map((record) => record.requestId);
}

/** Bounded, deterministic session title from the first prompt. No model call. */
export function deriveSessionTitle(prompt: string): string {
  const title = prompt.replaceAll(/\s+/g, " ").trim();
  if (title === "") return "New chat";
  if (title.length <= CONTROL_UI_TITLE_LIMIT) return title;
  return `${title.slice(0, CONTROL_UI_TITLE_LIMIT - 1)}…`;
}

export function isControlUiRequestId(value: unknown): value is string {
  return typeof value === "string" && CONTROL_UI_REQUEST_ID_PATTERN.test(value);
}

function isPromptMode(value: unknown): value is ControlUiPromptMode {
  return value === "followUp" || value === "steer";
}

export function normalizeControlUiPromptRequest(
  sessionKey: string,
  value: unknown,
): ControlUiPromptRequest | undefined {
  if (!isControlUiSessionKey(sessionKey)) return undefined;
  const body =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const { requestId, text, mode } = body;
  if (!isControlUiRequestId(requestId)) return undefined;
  if (typeof text !== "string" || text.trim() === "") return undefined;
  const promptMode = mode === undefined ? "followUp" : mode;
  if (!isPromptMode(promptMode)) return undefined;
  return { sessionKey, requestId, text, mode: promptMode };
}

export function normalizeControlUiSessionCreateRequest(
  value: unknown,
): ControlUiSessionCreateRequest {
  const body =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const title = typeof body.title === "string" ? body.title.replaceAll(/\s+/g, " ").trim() : "";
  return title === "" ? {} : { title: title.slice(0, CONTROL_UI_TITLE_LIMIT) };
}

export function normalizeControlUiActionRequest(
  value: unknown,
  requestId?: string,
): ControlUiActionRequest | undefined {
  const body =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  // Approval decisions are scoped by the route, so the body may omit the action.
  const action = body.action ?? (requestId === undefined ? undefined : "approve");
  if (action === "abort") return { action: "abort" };
  if (action === "compact") {
    const instructions =
      typeof body.instructions === "string" && body.instructions.trim() !== ""
        ? body.instructions
        : undefined;
    return instructions === undefined ? { action: "compact" } : { action: "compact", instructions };
  }
  if (action === "approve") {
    if (
      !isControlUiRequestId(requestId) ||
      typeof body.allow !== "boolean" ||
      typeof body.actor !== "string" ||
      body.actor.trim() === "" ||
      body.actor.length > 128
    ) {
      return undefined;
    }
    const reason =
      typeof body.reason === "string" && body.reason.trim() !== "" ? body.reason : undefined;
    return reason === undefined
      ? { action: "approve", requestId, allow: body.allow, actor: body.actor }
      : { action: "approve", requestId, allow: body.allow, actor: body.actor, reason };
  }
  return undefined;
}

export function normalizeControlUiTranscriptRequest(value?: unknown): {
  limit: number;
  before: string | undefined;
} {
  const request =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const { limit, before } = request;
  return {
    limit:
      typeof limit === "number" && Number.isFinite(limit)
        ? Math.min(CONTROL_UI_TRANSCRIPT_LIMIT, Math.max(1, Math.trunc(limit)))
        : CONTROL_UI_TRANSCRIPT_LIMIT,
    before:
      typeof before === "string" &&
      /^[1-9]\d{0,15}$/.test(before) &&
      Number.isSafeInteger(Number(before))
        ? before
        : undefined,
  };
}

// A stored subagent slug can include the "subagent-" prefix and a legacy deduplication
// suffix on top of a user-supplied slug. Allow these persisted keys as well.
export function isControlUiSessionKey(key: string): boolean {
  return /^agent:[a-z0-9][a-z0-9-]{0,31}:[a-z0-9][a-z0-9-]{0,71}$/.test(key);
}

export type ControlUiPendingApproval = {
  requestId: string;
  toolName: string;
  summary: string;
};

export type ControlUiLive = {
  status: "idle" | "running" | "waiting" | "retrying" | "compacting" | "approval";
  turn?: number;
  attempt?: number;
  retryAt?: number;
  error?: string;
  approvals?: ControlUiPendingApproval[];
  tools: {
    name: string;
    status: "pending" | "running" | "sleeping" | "waiting" | "done";
    droppedLines?: number;
  }[];
};

export type ControlUiSessionEvent = { key: string; live: ControlUiLive };
