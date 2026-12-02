import assert from "node:assert/strict";
import { test } from "node:test";
import { budgetWindow, measureBudget, type BudgetCounter } from "../src/budget/accounting.ts";

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { ROOT_CONVERSATION_ID, UsageDoc } from "@earendil-works/pi-durable";
import {
  createDefaultPhoenixConfig,
  MAIN_SESSION_KEY,
  readAuditEvents,
  type AgentConfig,
} from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";

const counter = (tokens: number, usd: number): BudgetCounter => ({
  tokens,
  usd,
  input: tokens,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  inputUsd: usd,
  outputUsd: 0,
  cacheReadUsd: 0,
  cacheWriteUsd: 0,
});

test("Berlin calendar boundaries account for daylight saving time", () => {
  const window = budgetWindow(Date.parse("2026-03-15T12:00Z"), "Europe/Berlin");
  assert.equal(new Date(window.start).toISOString(), "2026-02-28T23:00:00.000Z");
  assert.equal(new Date(window.end).toISOString(), "2026-03-31T22:00:00.000Z");
});

test("custom monthly reset waits until the configured local day", () => {
  const window = budgetWindow(Date.parse("2026-03-10T12:00Z"), "Europe/Berlin", 15);
  assert.equal(new Date(window.start).toISOString(), "2026-02-14T23:00:00.000Z");
  assert.equal(new Date(window.end).toISOString(), "2026-03-14T23:00:00.000Z");
});

test("durable samples exclude pre-install usage and flag mixed unknown pricing", () => {
  const now = Date.parse("2026-03-15T12:00Z");
  const window = budgetWindow(now, "UTC");
  const base = measureBudget(null, { paid: counter(100, 4) }, window, now);
  const reopened = JSON.parse(JSON.stringify(base));
  const next = measureBudget(
    reopened,
    { paid: counter(150, 6), unknown: counter(10, 0) },
    window,
    now + 3_600_000,
  );
  assert.equal(next.total.usd, 2);
  assert.equal(next.total.tokens, 60);
  assert.equal(next.unknownPricing, true);
  assert.equal(next.trackedSince, now);
});

test("an interval spanning a reset is excluded from confirmed spend", () => {
  const reset = Date.parse("2026-04-01T00:00Z");
  const previous = measureBudget(
    null,
    { paid: counter(100, 4) },
    budgetWindow(reset - 1, "UTC"),
    reset - 1,
  );
  const next = measureBudget(
    previous,
    { paid: counter(150, 6) },
    budgetWindow(reset + 1, "UTC"),
    reset + 1,
  );
  assert.equal(next.total.usd, 0);
  assert.equal(next.trackedSince, reset + 1);
});

test("the hourly task deduplicates notices over restart and gates only new owner prompts", async () => {
  const root = mkdtempSync(join(tmpdir(), "phoenix-budget-"));
  const config: AgentConfig = {
    dataDir: join(root, "data"),
    liveDir: join(root, "live"),
    stagingDir: join(root, "staging"),
    slot: "blue",
    generation: 1,
    heartbeatIntervalMs: 500,
    headless: true,
    provider: "faux",
    modelId: "faux-1",
    telegramBotToken: "",
    allowedTelegramUserId: 1,
  };
  for (const dir of [config.dataDir, config.liveDir, config.stagingDir]) mkdirSync(dir);
  const defaults = createDefaultPhoenixConfig(config);
  const configPath = join(config.dataDir, "phoenix.config.json");
  const saveConfig = (hardStopUsd: number) =>
    writeFileSync(
      configPath,
      JSON.stringify({
        ...defaults,
        budget: {
          enabled: true,
          monthlyUsd: 10,
          monthlyTokens: 10_000,
          hardStopUsd,
          notify: "both",
          thresholds: [0.5],
        },
      }),
    );
  saveConfig(6);
  let now = Date.parse("2026-03-15T12:00Z");
  const notifications = new Map<string, number>();
  const notices: string[] = [];
  let exerciseStatusTool = false;
  let statusOutput = "";
  const open = async () => {
    const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
    faux.setResponses(
      exerciseStatusTool
        ? [
            fauxAssistantMessage(fauxToolCall("budget_status", {}), { stopReason: "toolUse" }),
            ({ messages }) => {
              statusOutput = JSON.stringify(
                messages.find(
                  (message) =>
                    message.role === "toolResult" && message.toolName === "budget_status",
                ),
              );
              return fauxAssistantMessage("status read");
            },
          ]
        : [fauxAssistantMessage("accepted")],
    );
    const models = createModels();
    models.setProvider(faux.provider);
    return createPhoenixRuntime({
      config,
      models,
      now: () => now,
      onSwapRequested: () => undefined,
      onProactiveMessage: async (message, id) => {
        notices.push(message);
        notifications.set(id, (notifications.get(id) ?? 0) + 1);
      },
    });
  };
  let runtime: Awaited<ReturnType<typeof open>> | undefined;
  async function waitForTick() {
    assert.ok(runtime);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const tasks = (await runtime.harness.inspect(BACKGROUND_CONTEXT)).tasks;
      if (
        tasks.some(
          (task) =>
            task.record.kind === "phoenix.budget-guard" &&
            task.state.kind === "sleeping" &&
            (task.state.until ?? 0) > now,
        )
      )
        return;
      await setImmediate();
    }
    assert.fail("budget tick did not go to sleep");
  }
  async function recordSpend(usd: number) {
    assert.ok(runtime);
    await runtime.harness.commit(async (tx) => {
      const usage = await tx.doc(UsageDoc, ROOT_CONVERSATION_ID);
      const current = usage.models["faux/faux-1"];
      if (current === undefined) {
        usage.models["faux/faux-1"] = {
          input: usd * 1000,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: usd * 1000,
          cost: { input: usd, output: 0, cacheRead: 0, cacheWrite: 0, total: usd },
        };
      } else {
        current.input += usd * 1000;
        current.totalTokens += usd * 1000;
        current.cost.input += usd;
        current.cost.total += usd;
      }
    }, BACKGROUND_CONTEXT);
  }
  async function reopen() {
    await runtime?.close();
    runtime = undefined;
    now += 3_600_000;
    runtime = await open();
    await waitForTick();
    return runtime;
  }
  try {
    runtime = await open();
    await waitForTick();
    await recordSpend(7);
    runtime = await reopen();
    assert.deepEqual([...notifications.values()], [1]);
    await assert.rejects(runtime.prompt("new owner turn"), /Budget hard stop/);
    await assert.rejects(runtime.prompt("idle steer", { whenBusy: "steer" }), /Budget hard stop/);
    await assert.rejects(
      runtime.enqueueControlUiPrompt({
        requestId: "budget-test",
        sessionKey: MAIN_SESSION_KEY,
        text: "new browser turn",
        mode: "followUp",
      }),
      /Budget hard stop/,
    );
    runtime = await reopen();
    assert.deepEqual([...notifications.values()], [1]);
    assert.equal(
      readAuditEvents(join(config.dataDir, "deploy-history.jsonl")).filter(
        (e) => e.type === "budget",
      ).length,
      1,
    );
    saveConfig(20);
    assert.equal(await runtime.prompt("allowed again"), "accepted");
    now = Date.parse("2026-04-01T00:00Z");
    runtime = await reopen();
    await recordSpend(7);
    await runtime.harness.commit(async (tx) => {
      const usage = await tx.doc(UsageDoc, ROOT_CONVERSATION_ID);
      usage.tools["unpriced-probe"] = {
        input: 1_000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };
    }, BACKGROUND_CONTEXT);
    exerciseStatusTool = true;
    runtime = await reopen();
    assert.deepEqual([...notifications.values()], [1, 1, 1], notices.join("\n---\n"));
    assert.match(notices[0] ?? "", /Budget reached 50% of its USD allowance/);
    assert.ok(notices.some((notice) => /Cost unknown.*Known subtotal/.test(notice)));
    assert.ok(notices.some((notice) => /50% of its token allowance/.test(notice)));
    assert.ok(notices.some((notice) => /At this pace, allowance is exhausted/.test(notice)));
    assert.equal(await runtime.prompt("show budget status"), "status read");
    assert.match(statusOutput, /Partial coverage.*Cost unknown.*Top tracked sessions/);
    assert.match(statusOutput, /agent:main:main/);
  } finally {
    await runtime?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
