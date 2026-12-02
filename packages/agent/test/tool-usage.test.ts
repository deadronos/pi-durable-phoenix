import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type AgentConfig, ToolUsageDoc } from "@pi-phoenix/core";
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

describe("tool-usage counters survive a restart (#113)", () => {
  it("adds this process's calls to the persisted lifetime counts instead of overwriting them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-tool-usage-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      const target = join(config.stagingDir, "counted.txt");

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      // What a previous process left behind: 41 `write` calls across earlier generations.
      await runtime.harness.commit(async (tx) => {
        const doc = await tx.doc(ToolUsageDoc);
        doc.calls.write = 41;
        doc.updatedAt = 1;
      }, BACKGROUND_CONTEXT);

      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("write", { path: target, content: "hello" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("written"),
      ]);
      assert.equal(await runtime.prompt("Write the file."), "written");
      // close() is the last flush: 42 must be on disk before the harness closes.
      await runtime.close();

      // A fresh process on the same data dir, exactly as a swap or restart produces.
      const restarted = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const doc = await restarted.harness.snapshot(ToolUsageDoc, BACKGROUND_CONTEXT);
        assert.equal(
          doc?.calls.write,
          42,
          "one call after a restart adds to the 41 persisted ones: 41 (no flush on close) and 1 (absolute overwrite) are both wrong",
        );
      } finally {
        await restarted.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closes the remaining subsystems when one of them fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-tool-usage-close-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      const target = join(config.stagingDir, "pending.txt");

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("write", { path: target, content: "x" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("done"),
      ]);
      await runtime.prompt("Write the file.");
      // The harness is torn down underneath us, so `flushToolUsage` fails inside close(). Every later
      // step must still run and close() must still resolve.
      await runtime.harness.close(BACKGROUND_CONTEXT);
      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("two concurrent flushes count once (#113 review)", () => {
  it("does not inflate the lifetime counter when close() overlaps a running flush", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-tool-usage-race-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      const target = join(config.stagingDir, "raced.txt");

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      await runtime.harness.commit(async (tx) => {
        const doc = await tx.doc(ToolUsageDoc);
        doc.calls.write = 41;
        doc.updatedAt = 1;
      }, BACKGROUND_CONTEXT);
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("write", { path: target, content: "hello" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("written"),
      ]);
      assert.equal(await runtime.prompt("Write the file."), "written");

      // The 60 s pass and close() can overlap, and both snapshot the same pending delta before either
      // commits: the second subtraction then removes a counter that was already written. Two closes
      // queued together are that overlap, deterministically, through the public surface.
      const first = runtime.close();
      const second = runtime.close();
      await Promise.all([first, second]);

      const restarted = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const doc = await restarted.harness.snapshot(ToolUsageDoc, BACKGROUND_CONTEXT);
        assert.equal(
          doc?.calls.write,
          42,
          `41 persisted + 1 call, counted once — 43 means two flushes both wrote and both subtracted (got ${String(doc?.calls.write)})`,
        );
      } finally {
        await restarted.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
