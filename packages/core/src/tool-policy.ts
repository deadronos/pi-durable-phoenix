/**
 * Tool exposure policy: which tools the model is offered, which are deferred behind `tool_search`,
 * and which are not installed at all.
 *
 * Upstream already implements the mechanics — a registration with `deferred: true` is withheld
 * until `modelTools` (or `tool_search`) names it, and `modelTools`/`state.tools` filter the rest.
 * What was missing was a way to express the *policy* without editing code: this module compiles
 * config into those flags. Policies apply at registry build (boot), because the registry is built
 * before the harness exists.
 */

/** `name` matches literally; `prefix*` matches everything that starts with `prefix`. */
export function matchesToolPattern(name: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (trimmed === "") return false;
  if (trimmed.endsWith("*")) {
    return name.startsWith(trimmed.slice(0, -1));
  }
  return name === trimmed;
}

export function matchesAnyToolPattern(name: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesToolPattern(name, pattern));
}

export type ToolExposurePolicy = {
  /** Held back from the model until `tool_search` loads them (`deferred: true`). */
  defer?: readonly string[];
  /** Never installed; stronger than deferral, and independent of role gating. */
  without?: readonly string[];
};

export type ToolExposure = {
  /** Offered to the model on every call, in registry order. */
  offered: string[];
  /** Installed but withheld until searched for. */
  deferred: string[];
  /** Not installed at all. */
  removed: string[];
};

/**
 * Classify a tool surface against a policy. `without` wins over `defer`: a removed tool is not
 * merely hidden, it is absent.
 */
export function classifyToolExposure(
  names: readonly string[],
  policy: ToolExposurePolicy = {},
): ToolExposure {
  const removed: string[] = [];
  const deferred: string[] = [];
  const offered: string[] = [];
  const without = policy.without ?? [];
  const defer = policy.defer ?? [];
  for (const name of names) {
    if (matchesAnyToolPattern(name, without)) {
      removed.push(name);
      continue;
    }
    if (matchesAnyToolPattern(name, defer)) {
      deferred.push(name);
      continue;
    }
    offered.push(name);
  }
  return { offered, deferred, removed };
}

/**
 * The hot path for this runtime: tools used on nearly every turn, plus the discovery tool itself.
 * Everything else is a candidate for `tools.defer`. Documented rather than hardcoded so the owner
 * can deviate; `phoenix.config.json` is the source of truth.
 */
export const RECOMMENDED_ALWAYS_OFFERED: readonly string[] = [
  "read",
  "write",
  "edit",
  "bash",
  "tool_search",
  "current_time",
  "phoenix_status",
  "memory_read",
  "memory_search",
  "memory_write",
];

/** Explain a policy decision: used by `/status` and by the boot log when the surface is unusual. */
export function describeToolExposure(exposure: ToolExposure): string {
  const parts = [`${String(exposure.offered.length)} offered`];
  if (exposure.deferred.length > 0) parts.push(`${String(exposure.deferred.length)} deferred`);
  if (exposure.removed.length > 0) parts.push(`${String(exposure.removed.length)} removed`);
  return parts.join(", ");
}
