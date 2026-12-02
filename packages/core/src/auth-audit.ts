/**
 * Durable trail for credential and auth changes (#132).
 *
 * `deploy-history.jsonl` records swaps, boots and backups; it never recorded that the OpenCode key
 * was cleared, so an outage an hour later had no cause on disk. This is a **separate** file
 * (`<dataDir>/auth-audit.jsonl`) with its own bound, so credential events cannot be buried under
 * deploy noise and cannot grow without limit (#118's known problem).
 *
 * Rules:
 * - **Fingerprints only.** Callers pass `fingerprint`/`previousFingerprint`, never the key.
 * - Append-only; a failure to write must never break auth. Every write is best-effort.
 * - `0600` on create, one generation of rotation (`auth-audit.jsonl.1`) at {@link AUTH_AUDIT_MAX_BYTES},
 *   so the pair stays bounded at ~2× the cap without rewriting a file another process appends to.
 *
 * Node builtins only: the watchdog appends to the same file (`packages/watchdog/src/opencode-auth.ts`).
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import type { OpenCodeKeySource } from "./opencode-credentials.ts";

export const AUTH_AUDIT_FILE = "auth-audit.jsonl";
/** Small on purpose: these events are rare, and the file sits in a volume that gets backed up. */
export const AUTH_AUDIT_MAX_BYTES = 128 * 1024;

export type AuthAuditAction = "resolve" | "set" | "clear" | "model" | "disagree";

export interface AuthAuditEvent {
  timestamp: string;
  type: "auth";
  action: AuthAuditAction;
  /** Who acted: `agent-boot`, `dashboard`, `cli`. */
  actor: string;
  /** The credential this is about, e.g. `opencode-go`. */
  provider: string;
  /** Which store the key came from (`null` when none was found). */
  source: OpenCodeKeySource | null;
  /**
   * `sha256:<8 hex> len:<n>` of the key after the action — never the key.
   *
   * On a dashboard `set`/`clear`/`model` event this is **the dashboard store's** state, the same
   * place {@link previousFingerprint} is read from, so the two are comparable (#140 P1-2). On a boot
   * `resolve`/`disagree` event it is the winning store's.
   */
  fingerprint: string | null;
  /** The fingerprint that was replaced or removed, when the action changed something. */
  previousFingerprint?: string | null;
  /**
   * The key **in force** after the action, recorded only when it is not the one in the dashboard
   * store (env precedence, pi fallback, or a clear that leaves another store winning). Without it a
   * `set` under a shadowing `OPENCODE_API_KEY` would record the env key's fingerprint as if it were
   * the key just written — #140 P1-2. `null` = nothing is configured.
   */
  effectiveSource?: OpenCodeKeySource | null;
  effectiveFingerprint?: string | null;
  /** Dashboard-store entries a clear removed: `opencode-go` and/or the older `opencode`. */
  entriesRemoved?: string[];
  /** Stores consulted, in precedence order (boot resolution). */
  checked?: string[];
  /** Resulting state, so the record answers "was the provider configured afterwards?". */
  result: { configured: boolean; state: "configured" | "unconfigured" };
  /** Provider/model selection written alongside the key, when it changed (#132 item 4). */
  model?: { provider: string; modelId: string };
  /** `true` when the caller asked for the restart that makes the new key effective. */
  restartRequested?: boolean;
  slot?: string;
  generation?: number;
  pid?: number;
  /** Both fingerprints when two stores disagree — never key material. */
  disagreement?: { ours: string; pi: string } | null;
}

export function getAuthAuditPath(dataDir: string): string {
  return join(dataDir, AUTH_AUDIT_FILE);
}

/**
 * Rotates at the cap by renaming the live file to `auth-audit.jsonl.1` (replacing the previous
 * generation). A rename is atomic against a concurrent appender: whoever still holds the old file
 * writes into the rotated one, which is kept. No rewrite, no truncation of a file in use.
 */
function rotateIfNeeded(auditPath: string): void {
  try {
    if (!existsSync(auditPath)) return;
    if (statSync(auditPath).size < AUTH_AUDIT_MAX_BYTES) return;
    renameSync(auditPath, `${auditPath}.1`);
    // A rename carries the *live* file's mode to `.1`, so a file created before this module set
    // 0600 would keep 0644 for another generation (#140 P2-2).
    chmodSync(`${auditPath}.1`, 0o600);
  } catch {
    // A failing rotation must not stop the event from being appended.
  }
}

/**
 * Appends one event. Returns the path on success and `null` on any failure — callers treat the
 * audit trail as best-effort so a full disk or a read-only volume can never break auth.
 */
export function appendAuthAuditEvent(dataDir: string, event: AuthAuditEvent): string | null {
  const auditPath = getAuthAuditPath(dataDir);
  const line = `${JSON.stringify(event)}\n`;
  try {
    mkdirSync(dataDir, { recursive: true });
    rotateIfNeeded(auditPath);
    appendFileSync(auditPath, line, { encoding: "utf8", mode: 0o600 });
    // `mode` only applies on create; a pre-existing file from an earlier build may be looser.
    chmodSync(auditPath, 0o600);
    return auditPath;
  } catch {
    return null;
  }
}
