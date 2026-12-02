import type { SessionRecord } from "@pi-phoenix/core";

export function usageTotals(
  usage:
    | {
        models?: Record<string, { totalTokens?: number; cost?: { total?: number } }>;
        tools?: Record<string, { totalTokens?: number; cost?: { total?: number } }>;
      }
    | undefined,
): { tokens: number; costUsd: number; costKnown: boolean } {
  let tokens = 0;
  let costUsd = 0;
  for (const bucket of [usage?.models ?? {}, usage?.tools ?? {}]) {
    for (const entry of Object.values(bucket)) {
      tokens += entry.totalTokens ?? 0;
      costUsd += entry.cost?.total ?? 0;
    }
  }
  // A provider that reports tokens but no pricing leaves cost at 0: treat that as unknown.
  const costKnown = !(tokens > 0 && costUsd === 0);
  return { tokens, costUsd, costKnown };
}

/** The hard limits a session is measured against: the row's own, else the runtime defaults. */
export interface SessionBudgetLimits {
  tokens: number | null;
  usd: number | null;
}

export function sessionBudgetLimits(
  record: Pick<SessionRecord, "budgetTokens" | "usdBudget">,
  defaults: SessionBudgetLimits,
): SessionBudgetLimits {
  return {
    tokens: record.budgetTokens ?? defaults.tokens,
    usd: record.usdBudget ?? defaults.usd,
  };
}

/**
 * Why no further run may start for this row, or `null` (#141).
 *
 * One rule for the durable task's `run` phase and for `continueSession`: the tool must refuse a
 * resume for the same reason the run would refuse to start, or the owner gets "resumed" followed by
 * "budget exhausted" and a second failure. Round caps are deliberately *not* part of this: they pause
 * a run (see `continuable`), they do not end a session.
 */
export function budgetStopReason(
  record: Pick<
    SessionRecord,
    "usedTokens" | "costUsd" | "costKnown" | "budgetTokens" | "usdBudget"
  >,
  defaults: SessionBudgetLimits,
): string | null {
  const limits = sessionBudgetLimits(record, defaults);
  if (limits.tokens !== null && record.usedTokens >= limits.tokens) {
    return `token budget exhausted (${String(record.usedTokens)}/${String(limits.tokens)})`;
  }
  if (limits.usd !== null && record.costKnown && record.costUsd >= limits.usd) {
    return `USD budget exhausted ($${record.costUsd.toFixed(4)}/$${String(limits.usd)})`;
  }
  return null;
}
