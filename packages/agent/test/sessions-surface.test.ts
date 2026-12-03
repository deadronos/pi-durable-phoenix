import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { SessionRecord } from "@pi-phoenix/core";
import type { SubagentReport } from "../src/sessions/state.ts";
import * as sessions from "../src/sessions.ts";
import {
  budgetStopReason,
  createSubagentTask,
  READ_ONLY_FORBIDDEN_TOOLS,
  sessionBudgetLimits,
  SessionManager,
  SUBAGENT_FORBIDDEN_TOOLS,
  usageTotals,
} from "../src/sessions.ts";

/**
 * `sessions.ts` was split into `sessions/{types,budget,lease,reports,tools,subagent-task,
 * supervisor,messaging,lifecycle,maintenance}.ts` (#122 criterion 3). This fixture was captured
 * from the *unmodified* 2,104-line file before the first edit and records:
 *
 * - the module's exported names (a missing re-export breaks every importer),
 * - every `SessionManager` prototype member and its declared arity (a dropped or renamed method,
 *   or one that quietly lost a parameter, fails here),
 * - the forbidden-tool sets, and
 * - the budget helpers' output for fixed inputs.
 *
 * The record shapes are pinned at the type level below: `keyof` must stay exactly this union, so a
 * field added to `SessionRecord`/`SubagentReport` fails `pnpm check` rather than silently changing
 * what `/agents` and the report submission produce.
 */
const fixture = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "fixtures", "sessions-surface.json"),
    "utf8",
  ),
) as {
  exports: string[];
  functions: string[];
  sessionManagerPrototype: { name: string; arity: number | null }[];
  subagentForbiddenTools: string[];
  readOnlyForbiddenTools: string[];
  usageTotals: { tokens: number; costUsd: number; costKnown: boolean }[];
  sessionBudgetLimits: { tokens: number | null; usd: number | null }[];
  budgetStopReason: (string | null)[];
};

type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const recordKeys: Exact<
  keyof SessionRecord,
  | "key"
  | "conversationId"
  | "parentKey"
  | "kind"
  | "state"
  | "title"
  | "task"
  | "persona"
  | "model"
  | "createdAt"
  | "updatedAt"
  | "lastSummary"
  | "lastError"
  | "budgetTokens"
  | "usdBudget"
  | "maxTurns"
  | "taskId"
  | "phase"
  | "lastCompactedAt"
  | "compactedUsageTokens"
  | "readOnly"
  | "continuable"
  | "restartRecovery"
  | "usedTokens"
  | "costUsd"
  | "costKnown"
  | "turns"
  | "lastActivityAt"
  | "inFlightTools"
  | "nudges"
  | "lastNudgedAt"
  | "worktreePath"
> = true;
const reportKeys: Exact<
  keyof SubagentReport,
  "id" | "key" | "status" | "summary" | "createdAt" | "deliveredAt" | "continuable"
> = true;

const record = {
  usedTokens: 100,
  costUsd: 0.5,
  costKnown: true,
  budgetTokens: null,
  usdBudget: null,
};

describe("sessions.ts surface (#122)", () => {
  it("keeps the module's exports", () => {
    assert.deepEqual(Object.keys(sessions).toSorted(), fixture.exports);
    const functions = Object.entries(sessions)
      .filter(([, value]) => typeof value === "function")
      .map(([name]) => name)
      .toSorted();
    assert.deepEqual(functions, fixture.functions);
  });

  it("keeps every SessionManager method and its arity", () => {
    const live = Object.getOwnPropertyNames(SessionManager.prototype)
      .toSorted()
      .map((name) => {
        const value = Object.getOwnPropertyDescriptor(SessionManager.prototype, name)?.value as
          | ((...args: unknown[]) => unknown)
          | undefined;
        return { name, arity: typeof value === "function" ? value.length : null };
      });
    assert.deepEqual(live, fixture.sessionManagerPrototype);
  });

  it("keeps the forbidden-tool sets", () => {
    assert.deepEqual([...SUBAGENT_FORBIDDEN_TOOLS], fixture.subagentForbiddenTools);
    assert.deepEqual([...READ_ONLY_FORBIDDEN_TOOLS], fixture.readOnlyForbiddenTools);
  });

  it("keeps the exported record shapes", () => {
    // The constants are compile-time assertions; naming them keeps the linter honest.
    assert.equal(recordKeys && reportKeys, true);
    assert.equal(typeof createSubagentTask, "function");
  });

  it("keeps the budget helpers' results", () => {
    assert.deepEqual(
      [
        usageTotals(undefined),
        usageTotals({ models: { a: { totalTokens: 10, cost: { total: 0.5 } } } }),
        usageTotals({ models: { a: { totalTokens: 10 } } }),
        usageTotals({ tools: { b: { totalTokens: 5, cost: { total: 1 } } } }),
      ],
      fixture.usageTotals,
    );
    assert.deepEqual(
      [
        sessionBudgetLimits({ budgetTokens: null, usdBudget: null }, { tokens: 1, usd: 2 }),
        sessionBudgetLimits({ budgetTokens: 3, usdBudget: null }, { tokens: 1, usd: 2 }),
        sessionBudgetLimits({ budgetTokens: null, usdBudget: 4 }, { tokens: 1, usd: 2 }),
      ],
      fixture.sessionBudgetLimits,
    );
    assert.deepEqual(
      [
        budgetStopReason({ ...record, usedTokens: 0 }, { tokens: null, usd: null }),
        budgetStopReason(
          { ...record, usedTokens: 100, budgetTokens: 100 },
          { tokens: null, usd: null },
        ),
        budgetStopReason({ ...record, costUsd: 2, usdBudget: 2 }, { tokens: null, usd: null }),
        budgetStopReason(
          { ...record, costKnown: false, costUsd: 2, usdBudget: 1 },
          { tokens: null, usd: null },
        ),
        budgetStopReason({ ...record, usedTokens: 5 }, { tokens: 10, usd: 1 }),
      ],
      fixture.budgetStopReason,
    );
  });
});
