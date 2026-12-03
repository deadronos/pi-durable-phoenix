import { type Harness, UsageDoc } from "@earendil-works/pi-durable";
import { appendAuditEvent, type PhoenixConfigStore, readAuditEvents } from "@pi-phoenix/core";
import { type BudgetGuard, createBudgetGuard, usageStateToCounters } from "../budget/index.ts";
import { SessionsDoc } from "../sessions/state.ts";

/**
 * Wires the runtime's `BudgetGuard` to the harness usage store, per-session usage snapshots,
 * deduplicated audit events, and proactive owner notifications.
 */
export function createRuntimeBudgetGuard(deps: {
  harness: () => Harness;
  configStore: PhoenixConfigStore;
  now: () => number;
  auditPath: string;
  proactiveHandler: (text: string, id: string) => Promise<void>;
}): BudgetGuard {
  const { harness, configStore, now, auditPath, proactiveHandler } = deps;
  return createBudgetGuard({
    harness,
    settings: () => configStore.get().budget,
    now,
    usageReader: {
      readUsage: async (context) => usageStateToCounters(await harness().usage(context)),
      readSessionUsage: async (context) => {
        const rows = Object.values(
          (await harness().snapshot(SessionsDoc, context))?.sessions ?? {},
        );
        const entries = await Promise.all(
          rows.map(async ({ conversationId, key }) => {
            const usage = await harness().snapshot(UsageDoc, conversationId, context);
            const counters = Object.values(
              usageStateToCounters(usage ?? { models: {}, tools: {} }),
            );
            const total = counters.reduce(
              (sum, item) => ({
                tokens: sum.tokens + item.tokens,
                usd: sum.usd + item.usd,
              }),
              { tokens: 0, usd: 0 },
            );
            return [key, total] as const;
          }),
        );
        return Object.fromEntries(entries);
      },
    },
    sinks: {
      audit: (notice) => {
        if (
          readAuditEvents(auditPath, Number.MAX_SAFE_INTEGER).some(
            (event) => event.details?.budgetNoticeId === notice.id,
          )
        ) {
          return;
        }
        appendAuditEvent(auditPath, {
          timestamp: new Date(now()).toISOString(),
          type: "budget",
          summary: notice.text,
          details: { budgetNoticeId: notice.id },
        });
      },
      telegram: (notice) => proactiveHandler(notice.text, notice.id),
    },
  });
}
