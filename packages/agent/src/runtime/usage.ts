import type { UsageState } from "@earendil-works/pi-durable";

/** Aggregated token/cost totals for `/usage` and the dashboard snapshot. */
export interface UsageSnapshot {
  updatedAt: string;
  totals: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    costUsd: number;
  };
  models: UsageState["models"];
  tools: UsageState["tools"];
  activeTasks: number;
  decisionModel?: string;
}

export function summarizeUsage(usage: UsageState, activeTasks: number): UsageSnapshot {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let totalTokens = 0;
  let costUsd = 0;

  const accumulate = (
    bucket: Record<
      string,
      {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
        totalTokens?: number;
        cost?: { total?: number };
      }
    >,
  ) => {
    for (const entry of Object.values(bucket)) {
      input += entry.input ?? 0;
      output += entry.output ?? 0;
      cacheRead += entry.cacheRead ?? 0;
      cacheWrite += entry.cacheWrite ?? 0;
      totalTokens += entry.totalTokens ?? 0;
      costUsd += entry.cost?.total ?? 0;
    }
  };
  accumulate(usage.models);
  accumulate(usage.tools);

  return {
    updatedAt: new Date().toISOString(),
    totals: { input, output, cacheRead, cacheWrite, totalTokens, costUsd },
    models: usage.models,
    tools: usage.tools,
    activeTasks,
  };
}
