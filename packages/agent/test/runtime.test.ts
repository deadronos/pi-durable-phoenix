import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  type AgentConfig,
  getIpcPaths,
  loadAgentConfig,
  readJsonIfExists,
  recordBootCredentialAudit,
  type RestartFlagPayload,
  type RollbackNotice,
  type WakeupNotice,
  writeJsonAtomic,
} from "@pi-phoenix/core";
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

      const notifications: string[] = [];
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
        onProactiveMessage: async (msg) => {
          notifications.push(msg);
        },
      });
      await runtime.handlePostBootNotices();

      assert.equal(notifications.length, 2);
      assert.match(notifications[0] ?? "", /Rollback triggered/);
      assert.match(notifications[1] ?? "", /SyntaxError/);
      assert.equal(existsSync(ipc.rollbackNoticePath), false);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("queues a wake-up turn that runs on the next boot and is then deleted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-wakeup-test-"));
    try {
      const config = makeTempConfig(dir);
      const ipc = getIpcPaths(config.dataDir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      // Turn 1: the agent queues a wake-up instead of trying to survive the restart.
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("phoenix_queue_wakeup", {
            prompt: "Verify the rebuilt container: check /deploy drift and report.",
            reason: "post-rebuild check",
          }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Queued the post-rebuild check."),
      ]);

      const runtime1 = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      await runtime1.prompt("Queue a wake-up to verify the deploy", { requestId: "tg:1:900" });

      const queued = readJsonIfExists<WakeupNotice>(ipc.wakeupNoticePath);
      assert.ok(queued !== undefined, "wake-up notice must be written");
      assert.match(queued.prompt, /Verify the rebuilt container/);
      assert.equal(queued.reason, "post-rebuild check");
      assert.equal(queued.requestedBy, "blue/gen1");
      await runtime1.close();

      // "Boot": a fresh runtime against the same data dir picks the notice up and runs it.
      faux.setResponses([fauxAssistantMessage("Deploy verified: slot≈image≈origin/main.")]);
      const notices: string[] = [];
      const runtime2 = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
        onProactiveMessage: async (message) => {
          notices.push(message);
        },
      });
      await runtime2.handlePostBootNotices();
      await runtime2.close();

      assert.ok(
        notices.some((notice) => notice.includes("⏰ Wake-up (post-rebuild check)")),
        `expected a wake-up notice, got: ${JSON.stringify(notices)}`,
      );
      assert.ok(
        notices.some((notice) => notice.includes("Deploy verified")),
        `expected the wake-up turn's answer, got: ${JSON.stringify(notices)}`,
      );
      assert.equal(existsSync(ipc.wakeupNoticePath), false, "notice must be consumed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resumes a delayed wake-up after its IPC file was acknowledged and the worker stopped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-wakeup-reopen-"));
    try {
      const config = makeTempConfig(dir);
      const { wakeupNoticePath } = getIpcPaths(config.dataDir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      faux.setResponses([fauxAssistantMessage("Recovered delayed work.")]);
      const models = createModels();
      models.setProvider(faux.provider);
      const messages: string[] = [];
      let now = Date.now();
      const options = {
        config,
        models,
        now: () => now,
        onSwapRequested: () => undefined,
        onProactiveMessage: async (message: string) => {
          messages.push(message);
        },
      };
      const notice = { prompt: "Resume me", requestedAt: now, delaySeconds: 60 };
      writeJsonAtomic(wakeupNoticePath, notice);
      const first = await createPhoenixRuntime(options);
      try {
        void first.handlePostBootNotices().catch(() => undefined);
        for (let i = 0; i < 50 && existsSync(wakeupNoticePath); i++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(existsSync(wakeupNoticePath), false);
      } finally {
        await first.close();
      }
      now += 60_001;
      const second = await createPhoenixRuntime(options);
      try {
        for (let i = 0; i < 50 && messages.length < 2; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.match(messages[1] ?? "", /Recovered delayed work/);
        writeJsonAtomic(wakeupNoticePath, notice);
        await second.handlePostBootNotices();
        assert.equal(existsSync(wakeupNoticePath), false);
        assert.equal(messages.length, 2, "a repeated IPC event is acknowledged without a new task");
      } finally {
        await second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a fatal storage failure to the worker host exactly once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-storage-failure-"));
    const error = new Error("storage stopped");
    class FaultingStorage extends MemoryStorage {
      failing = false;

      override async commit(...args: Parameters<MemoryStorage["commit"]>) {
        if (this.failing) throw error;
        return super.commit(...args);
      }
    }
    const storage = new FaultingStorage();
    try {
      let failures = 0;
      const runtime = await createPhoenixRuntime({
        config: makeTempConfig(dir),
        storage,
        onSwapRequested: () => undefined,
        onStorageFailed: () => {
          failures++;
        },
      });
      try {
        storage.failing = true;
        await assert.rejects(
          runtime.root.submit({ type: "input", content: "Store this" }, BACKGROUND_CONTEXT),
          error,
        );
        await assert.rejects(runtime.harness.inspect(BACKGROUND_CONTEXT));
        assert.equal(failures, 1);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('appends the final reasoning when telegram.showThinking is "final"', async () => {
    // #113: the reasoning was read from the *entry* (`answer.content`), which has no content of its
    // own — it holds `model[0]`, the assistant message — so this setting was permanently a no-op.
    const dir = mkdtempSync(join(tmpdir(), "phoenix-thinking-final-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage([
          fauxThinking("The deploy drifted, so I checked the slot."),
          fauxText("Slot green matches origin/main."),
        ]),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        runtime.configStore.update((prev) => ({
          ...prev,
          telegram: {
            ...(prev.telegram ?? { liveProgress: false, progressThrottleMs: 1_500 }),
            showThinking: "final",
          },
        }));
        const reply = await runtime.prompt("Is the deploy clean?", { requestId: "tg:1:th" });
        assert.match(reply, /Slot green matches origin\/main\./);
        assert.match(
          reply,
          /🧠 Reasoning\nThe deploy drifted, so I checked the slot\./,
          "the answer carries the assistant message's reasoning",
        );
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hydrates OPENCODE_API_KEY from the dashboard store and reads model-config.json override", () => {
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
        HOME: join(dir, "home"),
      };
      const cfg = loadAgentConfig(env);
      assert.equal(env.OPENCODE_API_KEY, "sk-test-opencode-1234");
      assert.equal(cfg.provider, "opencode-go");
      assert.equal(cfg.modelId, "deepseek-v4.1-flash");
      assert.equal(cfg.openCodeAuth?.source, "opencode-auth-json");
      assert.equal(cfg.openCodeAuth?.configured, true);
      assert.equal(cfg.openCodeAuth?.fingerprint?.includes("sk-test-opencode-1234"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // #131: `pi auth login` alone must be enough — the pi store is a fallback, never a write target.
  it("falls back to the pi CLI store when the dashboard store holds no key", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-oc-pi-"));
    try {
      const dataDir = join(dir, "data");
      const home = join(dir, "home");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(home, ".pi", "agent"), { recursive: true });
      writeFileSync(
        join(home, ".pi", "agent", "auth.json"),
        JSON.stringify({ "opencode-go": { type: "api", key: "oc-pi-fallback-key-1234" } }),
      );

      const env: NodeJS.ProcessEnv = {
        PHOENIX_HEADLESS: "1",
        PHOENIX_DATA_DIR: dataDir,
        PHOENIX_OPENCODE_AUTH_PATH: join(dir, "empty", "auth.json"),
        XDG_DATA_HOME: join(dir, "xdg"),
        HOME: home,
      };
      const cfg = loadAgentConfig(env);
      assert.equal(env.OPENCODE_API_KEY, "oc-pi-fallback-key-1234");
      assert.equal(cfg.openCodeAuth?.source, "pi-auth-json");
      assert.match(cfg.openCodeAuth?.warnings.join(" ") ?? "", /fallback/);
      // The pi store is read, not adopted: nothing is written next to it.
      assert.deepEqual(
        readFileSync(join(home, ".pi", "agent", "auth.json"), "utf8"),
        JSON.stringify({ "opencode-go": { type: "api", key: "oc-pi-fallback-key-1234" } }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // #131: boot must survive a missing credential and say so — the age of `pi says ready` while
  // every turn failed started with this being silent.
  it("boots without a key, audits the resolution and reports it as unconfigured", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-oc-none-"));
    try {
      const dataDir = join(dir, "data");
      mkdirSync(dataDir, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        PHOENIX_HEADLESS: "1",
        PHOENIX_DATA_DIR: dataDir,
        PHOENIX_OPENCODE_AUTH_PATH: join(dir, "own", "auth.json"),
        XDG_DATA_HOME: join(dir, "xdg"),
        HOME: join(dir, "home"),
        OPENCODE_API_KEY: "",
      };

      const cfg = loadAgentConfig(env);
      assert.equal(env.OPENCODE_API_KEY, "", "an empty env var stays absent, it is not invented");
      assert.equal(cfg.openCodeAuth?.configured, false);
      assert.equal(cfg.openCodeAuth?.source, null);
      assert.match(cfg.openCodeAuth?.warnings[0] ?? "", /No OpenCode credential is configured/);
      // #140 P2-6: loading a config writes nothing — the boot site records the audit explicitly.
      assert.equal(existsSync(join(dataDir, "auth-audit.jsonl")), false);

      recordBootCredentialAudit(cfg);
      const audit = readFileSync(join(dataDir, "auth-audit.jsonl"), "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.equal(audit[0]?.type, "auth");
      assert.equal(audit[0]?.action, "resolve");
      assert.equal(audit[0]?.actor, "agent-boot");
      assert.deepEqual(audit[0]?.result, { configured: false, state: "unconfigured" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records a disagreement between the dashboard and pi stores without writing to either", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-oc-disagree-"));
    try {
      const dataDir = join(dir, "data");
      const home = join(dir, "home");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(home, ".pi", "agent"), { recursive: true });
      mkdirSync(join(dir, "own"), { recursive: true });
      writeFileSync(
        join(dir, "own", "auth.json"),
        JSON.stringify({ "opencode-go": { type: "api", key: "oc-ours-key-000000" } }),
      );
      writeFileSync(
        join(home, ".pi", "agent", "auth.json"),
        JSON.stringify({ "opencode-go": { type: "api", key: "oc-theirs-key-999999" } }),
      );

      const env: NodeJS.ProcessEnv = {
        PHOENIX_HEADLESS: "1",
        PHOENIX_DATA_DIR: dataDir,
        PHOENIX_OPENCODE_AUTH_PATH: join(dir, "own", "auth.json"),
        XDG_DATA_HOME: join(dir, "xdg"),
        HOME: home,
      };
      const cfg = loadAgentConfig(env);
      assert.equal(cfg.openCodeAuth?.source, "opencode-auth-json");
      assert.equal(cfg.openCodeAuth?.disagreement !== null, true);

      recordBootCredentialAudit(cfg);
      const text = readFileSync(join(dataDir, "auth-audit.jsonl"), "utf8");
      assert.equal(text.includes("oc-ours-key-000000"), false);
      assert.equal(text.includes("oc-theirs-key-999999"), false);
      const actions = text
        .trimEnd()
        .split("\n")
        .map((line) => (JSON.parse(line) as { action: string }).action);
      assert.deepEqual(actions, ["resolve", "disagree"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
