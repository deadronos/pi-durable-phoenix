import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type AgentConfig, loadAgentConfig } from "../src/config.ts";
import {
  getIpcPaths,
  readJsonIfExists,
  type RestartFlagPayload,
  type RollbackNotice,
  writeJsonAtomic,
} from "../src/ipc.ts";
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

describe("PhoenixRuntime (Pi Durable + SQLite)", () => {
  it("persists state across restarts and deduplicates by requestId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-agent-test-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      faux.setResponses([fauxAssistantMessage("Hello from Phoenix!")]);

      const runtime1 = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });

      const first = await runtime1.prompt("Hi", { requestId: "tg:1:100" });
      assert.equal(first, "Hello from Phoenix!");
      assert.equal(faux.state.callCount, 1);
      await runtime1.close();

      // Reopen against the exact same SQLite file
      const runtime2 = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });

      // Re-submitting the same requestId must return the stored answer without calling the model again
      const duplicate = await runtime2.prompt("Hi", { requestId: "tg:1:100" });
      assert.equal(duplicate, "Hello from Phoenix!");
      assert.equal(faux.state.callCount, 1);

      await runtime2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks writes outside the staging slot via beforeTool hook", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-guard-test-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      const forbiddenPath = join(config.liveDir, "pwned.ts");
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("write", { path: forbiddenPath, content: "bad" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Understood, write was blocked."),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });

      const reply = await runtime.prompt("Try writing to live slot", { requestId: "tg:1:101" });
      assert.equal(reply, "Understood, write was blocked.");
      assert.equal(existsSync(forbiddenPath), false);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes restart.flag and triggers onSwapRequested via phoenix_request_swap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-swap-test-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("phoenix_request_swap", {
            reason: "Added weather tool",
            skipPreflight: true,
          }),
          { stopReason: "toolUse" },
        ),
      ]);

      let swapFlag: RestartFlagPayload | undefined;
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: (flag) => {
          swapFlag = flag;
        },
      });

      await runtime.prompt("Deploy changes", { requestId: "tg:1:102" });

      assert.ok(swapFlag !== undefined);
      assert.equal(swapFlag.targetSlot, "green");
      assert.equal(swapFlag.reason, "Added weather tool");

      const ipc = getIpcPaths(config.dataDir);
      const storedFlag = readJsonIfExists<RestartFlagPayload>(ipc.restartFlagPath);
      assert.equal(storedFlag?.targetSlot, "green");

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("delivers rollback diagnostics back into the durable conversation on boot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-rollback-test-"));
    try {
      const config = makeTempConfig(dir);
      const ipc = getIpcPaths(config.dataDir);
      writeFileSync(ipc.lastCrashLogPath, "SyntaxError: Unexpected token '}' at src/index.ts:12\n");

      const notice: RollbackNotice = {
        failedSlot: "green",
        restoredSlot: "blue",
        failedGeneration: 2,
        reason: 'Slot "green" failed during boot (exit code 1).',
        crashLogPath: ipc.lastCrashLogPath,
        rolledBackAt: 1700000000000,
      };
      writeJsonAtomic(ipc.rollbackNoticePath, notice);

      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("I see the SyntaxError on line 12 and can fix it in green."),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });

      const notifications: string[] = [];
      await runtime.handlePostBootNotices(async (msg) => {
        notifications.push(msg);
      });

      assert.equal(notifications.length, 2);
      assert.match(notifications[0] ?? "", /Rollback triggered/);
      assert.match(notifications[1] ?? "", /SyntaxError/);
      assert.equal(existsSync(ipc.rollbackNoticePath), false);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hydrates OPENCODE_API_KEY from opencode auth.json and reads model-config.json override", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-oc-config-"));
    try {
      const dataDir = join(dir, "data");
      mkdirSync(dataDir, { recursive: true });
      const authPath = join(dir, "auth.json");
      writeFileSync(
        authPath,
        JSON.stringify({ "opencode-go": { type: "api", key: "sk-test-opencode-1234" } }),
      );
      writeFileSync(
        join(dataDir, "model-config.json"),
        JSON.stringify({ provider: "opencode-go", modelId: "deepseek-v4.1-flash" }),
      );

      const env: NodeJS.ProcessEnv = {
        PHOENIX_HEADLESS: "1",
        PHOENIX_DATA_DIR: dataDir,
        PHOENIX_OPENCODE_AUTH_PATH: authPath,
      };
      const cfg = loadAgentConfig(env);
      assert.equal(env.OPENCODE_API_KEY, "sk-test-opencode-1234");
      assert.equal(cfg.provider, "opencode-go");
      assert.equal(cfg.modelId, "deepseek-v4.1-flash");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
