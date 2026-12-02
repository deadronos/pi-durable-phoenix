import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type AgentConfig } from "@pi-phoenix/core";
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

describe("loop guard (#70)", () => {
  it("nudges repeated identical calls and eventually blocks them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-loop-guard-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      // The model asks for the same read six times, then answers. `read` on the same path with an
      // unchanged file is exactly the shape of the repetition loop the guard exists for.
      const target = join(dir, "loop-target.txt");
      writeFileSync(target, "unchanged\n", "utf8");
      faux.setResponses([
        ...Array.from({ length: 6 }, () =>
          fauxAssistantMessage(fauxToolCall("read", { path: target }), { stopReason: "toolUse" }),
        ),
        fauxAssistantMessage("stopped repeating myself"),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const answer = await runtime.prompt("Read that file until it changes.");
        assert.match(answer, /stopped repeating myself/);
        const stats = runtime.loopGuardStats();
        assert.ok(stats !== null, "the guard should have fired on six identical reads");
        assert.ok(stats.soft >= 1, `expected a nudge, got ${JSON.stringify(stats)}`);
        assert.ok(stats.hard >= 1, `expected a block, got ${JSON.stringify(stats)}`);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not fire for calls that keep producing new output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-loop-guard-poll-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      // `current_time` returns a fresh timestamp each call: identical arguments, changing output.
      faux.setResponses([
        ...Array.from({ length: 7 }, () =>
          fauxAssistantMessage(fauxToolCall("current_time", {}), { stopReason: "toolUse" }),
        ),
        fauxAssistantMessage("time is passing"),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const answer = await runtime.prompt("Poll the clock.");
        assert.match(answer, /time is passing/);
        assert.equal(runtime.loopGuardStats(), null, "a poll with changing output is not a loop");
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not let one conversation's repeats trip another conversation's guard", async () => {
    // #113: the guard held a single process-wide run counter, so two sessions making the same call
    // were counted as one loop. Two conversations, two identical reads each: with softAfter=3 that
    // is nothing to report — pre-fix the second conversation continued the first's count.
    const dir = mkdtempSync(join(tmpdir(), "phoenix-loop-guard-scope-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      const target = join(dir, "scoped-target.txt");
      writeFileSync(target, "unchanged\n", "utf8");
      const readTwiceThenAnswer = () => [
        fauxAssistantMessage(fauxToolCall("read", { path: target }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("read", { path: target }), { stopReason: "toolUse" }),
        fauxAssistantMessage("done reading"),
      ];
      faux.setResponses([...readTwiceThenAnswer(), ...readTwiceThenAnswer()]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        runtime.configStore.update((prev) => ({
          ...prev,
          tools: { ...prev.tools, loopGuard: { softAfter: 3, hardAfter: 6, ignore: [] } },
        }));
        const first = await runtime.createChatSession({ title: "one" });
        const second = await runtime.createChatSession({ title: "two" });
        await runtime.prompt("Read that file twice.", {
          conversationId: first.conversationId,
          requestId: "web:guard-1",
        });
        await runtime.prompt("Read that file twice.", {
          conversationId: second.conversationId,
          requestId: "web:guard-2",
        });
        assert.equal(
          runtime.loopGuardStats(),
          null,
          "two conversations x two identical reads is not a loop in either of them",
        );
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
