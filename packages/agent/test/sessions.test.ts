import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { type AgentConfig, MAIN_SESSION_KEY } from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";

function makeTempConfig(rootDir: string): AgentConfig {
  const dataDir = join(rootDir, "data");
  const liveDir = join(rootDir, "slots", "blue");
  const stagingDir = join(rootDir, "slots", "green");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(liveDir, { recursive: true });
  mkdirSync(stagingDir, { recursive: true });
  return {
    telegramBotToken: "",
    allowedTelegramUserId: 12345,
    provider: "faux",
    modelId: "faux-1",
    dataDir,
    liveDir,
    stagingDir,
    slot: "blue",
    generation: 1,
    heartbeatIntervalMs: 500,
    headless: true,
  };
}

describe("SessionManager (P1)", () => {
  it("records main, spawns deduped subagents, steers and closes them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-sessions-test-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("subagent ack 1"),
        fauxAssistantMessage("subagent ack 2"),
        fauxAssistantMessage("steered"),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });

      // main is recorded during boot
      const initial = await runtime.sessions();
      assert.ok(initial.some((session) => session.key === MAIN_SESSION_KEY));

      const first = await runtime.spawnSubagent({ task: "Investigate the flaky test" });
      assert.equal(first.key, "agent:main:subagent-investigate-the-flaky-test");
      assert.equal(first.parentKey, MAIN_SESSION_KEY);
      assert.equal(first.kind, "task");
      assert.equal(first.state, "running");

      const second = await runtime.spawnSubagent({ task: "Investigate the flaky test" });
      assert.equal(second.key, "agent:main:subagent-investigate-the-flaky-test-2");

      const listed = await runtime.sessions();
      const keys = listed.map((session) => session.key);
      assert.ok(keys.includes(first.key) && keys.includes(second.key));

      assert.equal((await runtime.steerSession("agent:main:nope", "hi")).ok, false);
      assert.equal((await runtime.steerSession(MAIN_SESSION_KEY, "hi")).ok, false);

      const steered = await runtime.steerSession(first.key, "Focus on the timeout assertion");
      assert.equal(steered.ok, true, steered.error ?? "steer failed");

      const closed = await runtime.closeSession(first.key, { reason: "done for the test" });
      assert.equal(closed.ok, true, closed.error ?? "close failed");
      const afterClose = await runtime.sessions();
      const closedRecord = afterClose.find((session) => session.key === first.key);
      assert.equal(closedRecord?.state, "done");
      assert.equal(closedRecord?.lastSummary, "done for the test");

      // main can never be closed
      assert.equal((await runtime.closeSession(MAIN_SESSION_KEY)).ok, false);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
