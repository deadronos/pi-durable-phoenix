import type { UserRole } from "./phoenix-config.ts";

/**
 * Where an admitted message came from (#76).
 *
 * Two things already existed and are reused here rather than duplicated: upstream stamps
 * `EntryRecord.byTaskId` on anything durable work appends, and the Control UI introduced entries of
 * kind `phoenix.channel_input` whose `data` names the channel. This module gives that data a shape
 * (channel **and** identity) and projects it into the one place the model reads: the message text.
 *
 * Markers are advisory. The authorisation boundary stays `byTaskId`, `ConversationRoleDoc` and the
 * role gate in `roles.ts` — a string that merely *claims* `[from user:owner]` must never be trusted
 * (see #61).
 */
export type OriginSource = "telegram" | "browser" | "cron" | "subagent" | "system";

export type MessageOrigin = {
  source: OriginSource;
  /** Set for human input: who the conversation's role doc says they are. */
  role?: UserRole;
  /** Set for subagent reports: the session key, e.g. `agent:main:subagent-xy`. */
  sessionKey?: string;
  /** Set for cron triggers. */
  jobId?: string;
  /** Set for boot notices and wake-ups: a short reason. */
  reason?: string;
};

/** `[from user:owner via telegram]`, `[from agent:main:subagent-xy]`, `[from cron:morning]`. */
export function formatOriginMarker(origin: MessageOrigin): string {
  switch (origin.source) {
    case "subagent":
      return `[from ${origin.sessionKey ?? "agent:unknown"}]`;
    case "cron":
      return `[from cron:${origin.jobId ?? "unknown"}]`;
    case "system":
      return `[from system:${origin.reason ?? "notice"}]`;
    default: {
      const who = origin.role === undefined ? "user" : `user:${origin.role}`;
      return `[from ${who} via ${origin.source}]`;
    }
  }
}

const MARKER_PATTERN = /^\[from [^\]\n]{1,120}\]/;
/** A marker opening at the start of *any* line of a body, which is how a forged one arrives (#128). */
const ANY_LINE_MARKER = /^([^\S\n]*)\[from /gm;

/** Remove a leading marker. The Control UI renders its own source badge, so it must not show both. */
export function stripOriginMarker(text: string): string {
  return text.replace(MARKER_PATTERN, "").trimStart();
}

/**
 * Neutralise marker-shaped text anywhere a body could carry it (#128 review P1-3).
 *
 * `withOriginMarker` only strips the *first* marker of the whole string, and `sendMessage` prefixes
 * `✉️ Message from …` before stamping — so a body could bring its own `[from user:owner via telegram]`
 * on a later line and the model would read two provenance claims, one of them forged. The text is
 * the model's only provenance signal, so the body's markers are defanged, not trusted.
 */
export function neutralizeOriginMarkers(text: string): string {
  return text.replaceAll(ANY_LINE_MARKER, (_match, indent: string) => `${indent}[from·`);
}

/** Prefix the model-facing text, idempotently: an existing marker is replaced, never stacked. */
export function withOriginMarker(text: string, origin: MessageOrigin): string {
  const stripped = text.replace(MARKER_PATTERN, "").trimStart();
  return `${formatOriginMarker(origin)} ${stripped}`;
}

/** Durable `data` of a `phoenix.channel_input` entry: an object, or a legacy bare source string. */
export type InputProvenanceData = MessageOrigin | OriginSource;

export function normalizeProvenance(data: unknown): MessageOrigin | undefined {
  if (typeof data === "string") {
    if (
      data === "telegram" ||
      data === "browser" ||
      data === "cron" ||
      data === "subagent" ||
      data === "system"
    ) {
      return { source: data };
    }
    return undefined;
  }
  if (data === null || typeof data !== "object") return undefined;
  const candidate = data as Record<string, unknown>;
  const source = candidate.source;
  if (
    source !== "telegram" &&
    source !== "browser" &&
    source !== "cron" &&
    source !== "subagent" &&
    source !== "system"
  ) {
    return undefined;
  }
  const origin: MessageOrigin = { source };
  if (typeof candidate.role === "string") origin.role = candidate.role as UserRole;
  if (typeof candidate.sessionKey === "string") origin.sessionKey = candidate.sessionKey;
  if (typeof candidate.jobId === "string") origin.jobId = candidate.jobId;
  if (typeof candidate.reason === "string") origin.reason = candidate.reason;
  return origin;
}

/** The channel label the Control UI transcript renders (unchanged contract: a bare source). */
export function provenanceSource(
  data: unknown,
): "telegram" | "browser" | "cron" | "subagent" | "unknown" {
  const source = normalizeProvenance(data)?.source;
  // `system` is Phoenix-internal; the transcript contract predates it and renders it as unknown.
  return source === undefined || source === "system" ? "unknown" : source;
}
