import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, UsageState } from "@earendil-works/pi-durable";
import { describeDecisionModel, writeJsonAtomic } from "@pi-phoenix/core";
import type { createDecisionService } from "../decision-model.ts";
import type { PhoenixRuntime } from "../runtime.ts";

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

/**
 * The `/usage` reader and the dashboard snapshot file. `writeUsageSnapshot` is best-effort: a failed
 * read or write must never fail the turn that triggered it (#122 criterion 3).
 */
export function createUsage(deps: {
  harness: Harness;
  decisionService: ReturnType<typeof createDecisionService>;
  snapshotPath: string;
}): {
  api: Pick<PhoenixRuntime, "getUsage" | "decisionModelStatus">;
  writeUsageSnapshot: () => Promise<void>;
} {
  const { harness, decisionService, snapshotPath } = deps;

  const getUsage = async (): Promise<UsageSnapshot> => {
    const [usage, inspection] = await Promise.all([
      harness.usage(BACKGROUND_CONTEXT),
      harness.inspect(BACKGROUND_CONTEXT),
    ]);
    return summarizeUsage(usage, inspection.tasks.length);
  };

  const decisionModelStatus = async () => {
    const status = await decisionService.status();
    return status === undefined ? undefined : describeDecisionModel(status);
  };

  const writeUsageSnapshot = async (): Promise<void> => {
    try {
      const snap = await getUsage();
      const decisionModel = await decisionModelStatus();
      writeJsonAtomic(
        snapshotPath,
        decisionModel === undefined ? snap : { ...snap, decisionModel },
      );
    } catch {
      // Non-fatal: snapshot is best-effort for Watchdog Dashboard
    }
  };

  return { api: { getUsage, decisionModelStatus }, writeUsageSnapshot };
}
