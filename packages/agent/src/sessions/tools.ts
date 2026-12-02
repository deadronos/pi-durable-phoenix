import type { Registry, ToolRegistration } from "@earendil-works/pi-durable";

export const SUBAGENT_FORBIDDEN_TOOLS = [
  "phoenix_request_swap",
  "phoenix_request_rebuild",
] as const;

/**
 * Tools a `readOnly` worker loses on top of those (#114 review P2-5).
 *
 * `readOnly` was a promise in the session row — "this task does not write the staging slot" — that
 * nothing enforced: the worker skipped the write lease but kept `write` and `edit`, so two "parallel
 * reviews" could still race on the same file with no lease between them. The conversation is created
 * with those tools removed, so the promise is a capability.
 *
 * `bash` stays: a reviewer needs `git`, `pnpm test` and `rg`, and a shell cannot be reduced to a
 * read-only subset. That sentence is the honest one — `bash` can still write, which is why
 * `readOnly` narrows the *lease* claim and never was, and never becomes, a security boundary.
 */
export const READ_ONLY_FORBIDDEN_TOOLS = ["write", "edit"] as const;

export function toolRegistrations(
  registry: Registry,
  names: readonly string[],
): ToolRegistration[] {
  const wanted = new Set<string>(names);
  return registry
    .snapshot()
    .tools()
    .filter((entry) => wanted.has(entry.tool.name))
    .map((entry) => entry.tool);
}
