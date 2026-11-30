import { defineDoc } from "@earendil-works/pi-durable";

/**
 * Per-tool call counters, split by who issued the call.
 *
 * `ToolHookCall.parent` is set only for a nested call — one a running tool made through
 * `executeTool()`. That distinction is what tells "code mode earns its keep" (one `codemode` call
 * fanning out into many nested calls) apart from "code mode is a wrapper around one tool"
 * (≈1:1), which is its failure mode on a fast/cheap model (#66).
 */
export type ToolUsageState = {
  /** Model-issued calls, by tool name. */
  calls: Record<string, number>;
  /** Nested calls (`parent` set), by tool name: what tools did while running inside a tool. */
  nested: Record<string, number>;
  /** Loop-guard triggers (#70), monotonic per process. */
  guards?: { soft: number; hard: number };
  updatedAt: number;
};

export const ToolUsageDoc = defineDoc<ToolUsageState>({
  kind: "phoenix.tool_usage",
  version: 1,
  scope: "session",
  initial: () => ({ calls: {}, nested: {}, updatedAt: 0 }),
  checkpointWhen: () => false,
});

export type ToolUsageSummary = {
  total: number;
  nestedTotal: number;
  codemode: { calls: number; nested: number };
  calls: Record<string, number>;
  nested: Record<string, number>;
};

export function summarizeToolUsage(state: ToolUsageState | undefined): ToolUsageSummary {
  const calls = state?.calls ?? {};
  const nested = state?.nested ?? {};
  return {
    total: Object.values(calls).reduce((sum, count) => sum + count, 0),
    nestedTotal: Object.values(nested).reduce((sum, count) => sum + count, 0),
    codemode: { calls: calls.codemode ?? 0, nested: nested.codemode ?? 0 },
    calls,
    nested,
  };
}

/** `Tool calls: 412 (code mode 3 → 12 nested)` — or null when nothing has been counted yet. */
export function describeToolUsage(summary: ToolUsageSummary): string | null {
  if (summary.total === 0) return null;
  if (summary.codemode.calls === 0) return `Tool calls: ${String(summary.total)}`;
  return `Tool calls: ${String(summary.total)} (code mode ${String(summary.codemode.calls)} → ${String(summary.nestedTotal)} nested)`;
}
