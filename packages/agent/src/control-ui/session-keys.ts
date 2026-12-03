import { createHash } from "node:crypto";
import { isControlUiSessionKey, redactText, type SessionRecord } from "@pi-phoenix/core";

const SESSION_ALIAS = /^agent:main:session-[a-f0-9]{32}$/;

export function publicSessionKey(key: string): string {
  if (isControlUiSessionKey(key) && !SESSION_ALIAS.test(key) && redactText(key) === key) {
    return key;
  }
  // Reserve the alias format so a persisted key cannot shadow another session's alias.
  return `agent:main:session-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

/**
 * Resolve a public key back to its stored row: the Control UI never sees a key that is unsafe to
 * route, so writes must accept the same alias the read projection served (#112).
 */
export function findPublicSession(
  records: readonly SessionRecord[],
  key: string,
): SessionRecord | undefined {
  return records.find((record) => publicSessionKey(record.key) === key);
}
