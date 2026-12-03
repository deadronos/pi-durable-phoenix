import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type TaskId } from "@earendil-works/pi-durable";
import { type AgentConfig } from "@pi-phoenix/core";
import { SessionsDoc } from "../src/sessions/state.ts";
import { createPhoenixRuntime } from "../src/runtime.ts";

function makeTempConfig(rootDir: string): AgentConfig {
  const dataDir = join(rootDir, "data");
  const liveDir = join(rootDir, "slots", "blue");
  const stagingDir = join(rootDir, "slots", "green");
  const workspaceDir = join(rootDir, "workspace");
  for (const dir of [dataDir, liveDir, stagingDir, workspaceDir])
    mkdirSync(dir, { recursive: true });
  return {
    telegramBotToken: "",
    allowedTelegramUserId: 11111,
    provider: "faux",
    modelId: "faux-1",
    dataDir,
    liveDir,
    stagingDir,
    workspaceDir,
    slot: "blue",
    generation: 1,
    heartbeatIntervalMs: 500,
    headless: true,
  };
}

/**
 * Run one subagent task to completion **and** the report turn it admits into the main conversation.
 * The report is a real follow-up input and consumes the next faux response.
 */
async function settleTask(
  runtime: Awaited<ReturnType<typeof createPhoenixRuntime>>,
  taskId: string | null,
): Promise<void> {
  assert.ok(taskId !== null);
  await runtime.harness.waitForTask(Number(taskId) as TaskId, BACKGROUND_CONTEXT);
  await runtime.harness.waitForIdle(BACKGROUND_CONTEXT);
}

describe("Subagent run bounds (#114)", () => {
  it("applies maxTurns to a spawned subagent's conversation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-subagent-maxturns-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([fauxAssistantMessage("bounded")]);
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const spawned = await runtime.spawnSubagent({ task: "Bounded", maxTurns: 2 });
        const agent = await runtime.harness.snapshot(
          AgentDoc,
          spawned.conversationId,
          BACKGROUND_CONTEXT,
        );
        assert.equal(
          agent?.maxTurns,
          2,
          "the run cap the session row promises must also bound turns inside one run",
        );
        assert.equal(spawned.maxTurns, 2);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts a warm run with fresh per-run accounting and a parked phase", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-warm-accounting-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("first warm run"),
        fauxAssistantMessage("report received"),
        fauxAssistantMessage("second warm run"),
        fauxAssistantMessage("report received again"),
      ]);
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const first = await runtime.spawnWarmSubagent({ task: "Warm one" });
        await settleTask(runtime, first.taskId);
        // What a provider that reports tokens leaves behind: the budget check reads these next time.
        await runtime.harness.commit(async (tx) => {
          const doc = await tx.doc(SessionsDoc);
          const record = doc.sessions[first.key];
          assert.ok(record !== undefined);
          record.usedTokens = 5_000;
          record.costUsd = 1;
          record.costKnown = true;
          record.maxTurns = 9;
        }, BACKGROUND_CONTEXT);

        const second = await runtime.spawnWarmSubagent({ task: "Warm two", budgetTokens: 1_000 });
        assert.equal(second.usedTokens, 0, "the previous run's tokens are not this run's budget");
        assert.equal(second.costUsd, 0);
        assert.equal(second.phase, "awaiting-run");
        const agent = await runtime.harness.snapshot(
          AgentDoc,
          second.conversationId,
          BACKGROUND_CONTEXT,
        );
        assert.notEqual(
          agent?.maxTurns,
          9,
          "a warm run without a cap clears the previous run's cap",
        );

        await settleTask(runtime, second.taskId);
        const settled = (await runtime.sessions()).find((session) => session.key === second.key);
        assert.equal(
          settled?.state,
          "done",
          `a warm run must not inherit the previous run's spend (${String(settled?.lastError)})`,
        );
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
