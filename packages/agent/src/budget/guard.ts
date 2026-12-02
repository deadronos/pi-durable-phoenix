import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  type Harness,
  ROOT_CONVERSATION_ID,
  type TaskId,
  UsageDoc,
  type UsageState,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import {
  appendAuditEvent,
  ConversationRoleDoc,
  isDelegatedWorkerConversation,
  type PhoenixBehaviorConfig,
  readAuditEvents,
  redactText,
  SessionsDoc,
  serialised,
} from "@pi-phoenix/core";
import {
  budgetWindow,
  type BudgetCounter,
  type BudgetSample,
  measureBudget,
} from "./accounting.ts";

type Settings = NonNullable<PhoenixBehaviorConfig["budget"]>;
type Notice = { id: string; text: string; notify: "audit" | "telegram" | "both" };
type Spend = { usd: number; tokens: number };
type SessionSample = {
  window: BudgetSample["window"];
  counters: Record<string, Spend>;
  sessionSpend: Record<string, Spend>;
};
type GuardState = {
  taskId: TaskId | null;
  sample: BudgetSample | null;
  sessionSample: SessionSample | null;
  sent: string[];
  pending: Notice[];
};

const BudgetDoc = defineDoc<GuardState>({
  kind: "phoenix.budget",
  scope: "session",
  version: 1,
  initial: () => ({ taskId: null, sample: null, sessionSample: null, sent: [], pending: [] }),
  checkpointWhen: () => true,
});

const HOUR = 3_600_000;
const usd = (value: number): string => `$${value.toFixed(2)}`;
const count = new Intl.NumberFormat("en-US");
const iso = (value: number): string => new Date(value).toISOString();
const windowFor = (now: number, settings: Settings) =>
  budgetWindow(
    now,
    settings.timezone ?? "UTC",
    settings.period === "monthly-reset" ? settings.resetDay : 1,
  );

function usageCounters(usage: UsageState): Record<string, BudgetCounter> {
  const values: Record<string, BudgetCounter> = {};
  for (const kind of ["models", "tools"] as const) {
    for (const [label, value] of Object.entries(usage[kind])) {
      values[`${kind}:${label}`] = {
        usd: value.cost.total,
        tokens: value.totalTokens,
        input: value.input,
        output: value.output,
        cacheRead: value.cacheRead,
        cacheWrite: value.cacheWrite,
        inputUsd: value.cost.input,
        outputUsd: value.cost.output,
        cacheReadUsd: value.cost.cacheRead,
        cacheWriteUsd: value.cost.cacheWrite,
      };
    }
  }
  return values;
}

function statusText(sample: BudgetSample, settings: Settings): string {
  const { total, window } = sample;
  const useTokens = sample.unknownPricing;
  const used = useTokens ? total.tokens : total.usd;
  const allowance = useTokens ? settings.monthlyTokens : settings.monthlyUsd;
  const format = useTokens ? (value: number) => `${count.format(value)} tokens` : usd;
  const progress =
    allowance === undefined
      ? `${format(used)} tracked. Set budget.monthlyTokens to enable token thresholds.`
      : `${format(used)} / ${format(allowance)} (${((used / allowance) * 100).toFixed(1)}%)`;
  const elapsed = sample.sampledAt - sample.trackedSince;
  const days =
    allowance === undefined || elapsed <= 0 || used <= 0
      ? undefined
      : (Math.max(allowance - used, 0) * elapsed) / used / (24 * HOUR);
  return [
    `Budget window (${settings.timezone ?? "UTC"}): ${iso(window.start)} to ${iso(window.end)}`,
    ...(sample.trackedSince > window.start
      ? [`Partial coverage from ${iso(sample.trackedSince)}`]
      : []),
    useTokens ? `Cost unknown. Known subtotal ${usd(total.usd)}. ${progress}` : progress,
    ...(days === undefined
      ? []
      : [
          days === 0
            ? "Allowance reached."
            : `At this pace, allowance is exhausted in ${days.toFixed(1)} days.`,
        ]),
    `Tokens: ${count.format(total.input)} fresh input, ${count.format(total.output)} output, ${count.format(total.cacheRead)} cache read, ${count.format(total.cacheWrite)} cache write.`,
    `Known cost: ${usd(total.inputUsd)} fresh input, ${usd(total.outputUsd)} output, ${usd(total.cacheReadUsd)} cache read, ${usd(total.cacheWriteUsd)} cache write.`,
  ].join("\n");
}

function thresholdNotices(
  sample: BudgetSample,
  settings: Settings,
  sent: readonly string[],
): Notice[] {
  const notify = settings.notify ?? "both";
  const prefix = `budget:${sample.window.start}:${sample.window.end}:`;
  const results: Notice[] = [];
  if (sample.unknownPricing && !sent.includes(`${prefix}unknown`)) {
    results.push({ id: `${prefix}unknown`, text: statusText(sample, settings), notify });
  }
  const tokens = sample.unknownPricing;
  const used = tokens ? sample.total.tokens : sample.total.usd;
  const allowance = tokens ? settings.monthlyTokens : settings.monthlyUsd;
  if (allowance === undefined) return results;
  for (const threshold of [...new Set(settings.thresholds ?? [0.5, 0.8, 0.95])].toSorted(
    (a, b) => a - b,
  )) {
    const id = `${prefix}${threshold}`;
    if (used < allowance * threshold || sent.includes(id)) continue;
    results.push({
      id,
      notify,
      text: `Budget reached ${String(threshold * 100)}% of its ${tokens ? "token" : "USD"} allowance.\n${statusText(sample, settings)}`,
    });
  }
  return results;
}

export function createBudgetGuard(deps: {
  harness: () => Harness;
  settings: () => Settings | undefined;
  now: () => number;
  auditPath: string;
  telegram: (text: string, id: string) => Promise<void>;
}) {
  type Checkpoint = { phase: "sample" } | { phase: "deliver"; nextAt: number };
  const measure = async (previous: BudgetSample | null, settings: Settings, context: Context) => {
    const counters = usageCounters(await deps.harness().usage(context));
    const now = deps.now();
    return measureBudget(previous, counters, windowFor(now, settings), now);
  };

  const sessionUsage = async (context: Context) => {
    const harness = deps.harness();
    const rows = Object.values((await harness.snapshot(SessionsDoc, context))?.sessions ?? {});
    const entries = await Promise.all(
      rows.map(async ({ conversationId, key }) => {
        const usage = await harness.snapshot(UsageDoc, conversationId, context);
        const counters = Object.values(usageCounters(usage ?? { models: {}, tools: {} }));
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
  };

  const checkSessionRollup = async (
    previous: SessionSample | null,
    sample: BudgetSample,
    context: Context,
  ) => {
    const counters = await sessionUsage(context);
    if (
      previous?.window.start !== sample.window.start ||
      previous.window.end !== sample.window.end
    ) {
      return { window: sample.window, counters, sessionSpend: {} };
    }
    const empty = { tokens: 0, usd: 0 };
    const accumulated = { ...previous.sessionSpend };
    for (const [key, value] of Object.entries(counters)) {
      const before = previous.counters[key] ?? empty;
      const current = accumulated[key] ?? empty;
      accumulated[key] = {
        tokens: current.tokens + Math.max(0, value.tokens - before.tokens),
        usd: current.usd + Math.max(0, value.usd - before.usd),
      };
    }
    return { window: sample.window, counters, sessionSpend: accumulated };
  };

  const task = defineTask<null, Checkpoint, null>({
    name: "phoenix.budget-guard",
    version: 1,
    initial: () => ({ phase: "sample" }),
    phases: {
      sample: async (_task, runtime, context) => {
        const settings = deps.settings();
        const now = deps.now();
        try {
          const previous = await runtime.snapshot(BudgetDoc, context);
          const sample =
            settings?.enabled === true
              ? await measure(previous?.sample ?? null, settings, context)
              : null;
          const sessionSample =
            sample === null
              ? null
              : await checkSessionRollup(previous?.sessionSample ?? null, sample, context);
          const notices =
            sample !== null && settings !== undefined
              ? thresholdNotices(sample, settings, previous?.sent ?? [])
              : [];
          const nextAt = Math.min(now + HOUR, sample?.window.end ?? Infinity);
          await runtime.commit(async (tx) => {
            const state = await tx.doc(BudgetDoc);
            state.sample = sample;
            state.sessionSample = sessionSample;
            const prefix =
              sample === null ? "" : `budget:${sample.window.start}:${sample.window.end}:`;
            if (sample !== null) state.sent = state.sent.filter((id) => id.startsWith(prefix));
            for (const notice of notices) {
              state.sent.push(notice.id);
              state.pending.push(notice);
            }
            return { status: "running", checkpoint: { phase: "deliver", nextAt } };
          }, context);
        } catch (error) {
          console.error("[pi-phoenix] Budget sample failed:", error);
          await runtime.sleepUntil(now + HOUR, { phase: "sample" }, context);
        }
      },
      deliver: async (current, runtime, context) => {
        const state = await runtime.snapshot(BudgetDoc, context);
        for (const notice of state?.pending ?? []) {
          try {
            if (
              notice.notify !== "telegram" &&
              !readAuditEvents(deps.auditPath, Number.MAX_SAFE_INTEGER).some(
                (event) => event.details?.budgetNoticeId === notice.id,
              )
            ) {
              appendAuditEvent(deps.auditPath, {
                timestamp: iso(deps.now()),
                type: "budget",
                summary: notice.text,
                details: { budgetNoticeId: notice.id },
              });
            }
            if (notice.notify !== "audit") await deps.telegram(notice.text, notice.id);
            await runtime.commit(async (tx) => {
              const stored = await tx.doc(BudgetDoc);
              stored.pending = stored.pending.filter(({ id }) => id !== notice.id);
              return undefined;
            }, context);
          } catch (error) {
            console.error("[pi-phoenix] Budget notice delivery failed:", error);
          }
        }
        await runtime.sleepUntil(current.state.checkpoint.nextAt, { phase: "sample" }, context);
      },
    },
    abort: (_task, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  let ensured = false;
  const ensure = serialised(async () => {
    if (ensured || deps.settings()?.enabled !== true) return;
    const harness = deps.harness();
    const existing = (await harness.snapshot(BudgetDoc, BACKGROUND_CONTEXT))?.taskId;
    const record =
      existing == null ? undefined : await harness.getTask(existing, BACKGROUND_CONTEXT);
    if (record?.state.status !== undefined && record.state.status !== "terminal") {
      ensured = true;
      return;
    }
    await harness.commit(async (tx) => {
      const state = await tx.doc(BudgetDoc);
      state.taskId = await tx.createTask(task, null, {
        conversationId: ROOT_CONVERSATION_ID,
        ownership: { kind: "conversation" },
        background: true,
      });
    }, BACKGROUND_CONTEXT);
    ensured = true;
  });

  const extension = defineExtension({
    name: "phoenix-budget-guard",
    tasks: [task],
    tools: [
      defineTool({
        name: "budget_status",
        description:
          "Show tracked spending and the allowance for the current budget window. Owner only.",
        parameters: obj({}),
        replay: "safe",
        execute: async (_args, api, context) => {
          const role = await api.snapshot(ConversationRoleDoc, api.conversationId, context);
          const tracked = await api.snapshot(SessionsDoc, context);
          if (
            (api.conversationId !== ROOT_CONVERSATION_ID && role?.role !== "owner") ||
            isDelegatedWorkerConversation(tracked?.sessions, api.conversationId)
          ) {
            return {
              isError: true,
              output: [{ type: "text", text: "Budget status is owner-only." }],
            };
          }
          const settings = deps.settings();
          let text = "Budget guard is disabled.";
          if (settings?.enabled === true) {
            const stored = await api.snapshot(BudgetDoc, context);
            const sample = await measure(stored?.sample ?? null, settings, context);
            text = statusText(sample, settings);
            const { sessionSpend } = await checkSessionRollup(
              stored?.sessionSample ?? null,
              sample,
              context,
            );
            const top = Object.entries(sessionSpend)
              .filter(([, value]) => value.tokens > 0 || value.usd > 0)
              .toSorted(([, a], [, b]) =>
                sample.unknownPricing ? b.tokens - a.tokens : b.usd - a.usd,
              )
              .slice(0, 5);
            if (top.length > 0) {
              text +=
                "\nTop tracked sessions:\n" +
                top
                  .map(
                    ([key, value]) =>
                      `- ${redactText(key)}: ${usd(value.usd)} known, ${count.format(value.tokens)} tokens`,
                  )
                  .join("\n");
            }
          }
          return { output: [{ type: "text", text }] };
        },
      }),
    ],
  });

  return {
    extension,
    ensure,
    async refusal(): Promise<string | undefined> {
      const settings = deps.settings();
      if (settings?.enabled !== true || settings.hardStopUsd == null) return undefined;
      const previous = (await deps.harness().snapshot(BudgetDoc, BACKGROUND_CONTEXT))?.sample;
      if (previous == null) return undefined;
      const sample = await measure(previous, settings, BACKGROUND_CONTEXT);
      if (sample.total.usd < settings.hardStopUsd) return undefined;
      return `Budget hard stop: tracked spend ${usd(sample.total.usd)} reached the configured limit of ${usd(settings.hardStopUsd)}. Raise or disable budget.hardStopUsd to start another turn.`;
    },
  };
}
