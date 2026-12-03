import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { type AgentConfig, MAIN_SESSION_KEY } from "@pi-phoenix/core";
import { SessionLeaseDoc, SessionsDoc } from "../src/sessions/state.ts";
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

type Runtime = Awaited<ReturnType<typeof createPhoenixRuntime>>;

async function withRuntime(
  run: (runtime: Runtime, faux: ReturnType<typeof fauxProvider>) => Promise<void>,
  prefix: string,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `phoenix-${prefix}-`));
  try {
    const config = makeTempConfig(dir);
    const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const runtime = await createPhoenixRuntime({
      config,
      models,
      onSwapRequested: () => undefined,
    });
    try {
      await run(runtime, faux);
    } finally {
      await runtime.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

describe("Session activity signal (#126)", () => {
  it("persists lastActivityAt and the in-flight tool count, and renews the write lease", async () => {
    await withRuntime(async (runtime) => {
      const main = (await runtime.sessions()).find((row) => row.key === MAIN_SESSION_KEY);
      assert.ok(main, "main session must exist");

      // A lease written at run start: 120 s TTL, no renewal anywhere before #126.
      const startedAt = Date.now() - 10 * 60_000;
      await runtime.harness.commit(async (tx) => {
        const lease = await tx.doc(SessionLeaseDoc);
        lease.lease = {
          holder: MAIN_SESSION_KEY,
          acquiredAt: startedAt,
          renewedAt: startedAt,
          expiresAt: startedAt + 120_000,
        };
        const doc = await tx.doc(SessionsDoc);
        const record = doc.sessions[MAIN_SESSION_KEY];
        assert.ok(record);
        record.lastActivityAt = startedAt;
        record.inFlightTools = 0;
      }, BACKGROUND_CONTEXT);

      await runtime.noteSessionActivity(main.conversationId, 1);

      const afterStart = (await runtime.sessions()).find((row) => row.key === MAIN_SESSION_KEY);
      assert.equal(afterStart?.inFlightTools, 1, "a started tool is visible in the store");
      assert.ok(
        (afterStart?.lastActivityAt ?? 0) > startedAt,
        "activity must move on a tool start, not only on a transition",
      );
      const renewed = await runtime.leaseStatus();
      assert.ok(
        renewed.expiresAt > startedAt + 120_000,
        "a working session must renew its write lease instead of letting it expire",
      );

      await runtime.noteSessionActivity(main.conversationId, -1);
      const afterFinish = (await runtime.sessions()).find((row) => row.key === MAIN_SESSION_KEY);
      assert.equal(afterFinish?.inFlightTools, 0, "a finished tool decrements the counter");

      // A model message stamps liveness without disturbing the counter.
      await runtime.noteSessionActivity(main.conversationId);
      const afterMessage = (await runtime.sessions()).find((row) => row.key === MAIN_SESSION_KEY);
      assert.equal(afterMessage?.inFlightTools, 0);
    }, "session-activity");
  });

  it("observes the counter at 1 while a tool is really running", { timeout: 30_000 }, async () => {
    // The previous version of this test only checked 0 at the end, which is also true when
    // `beforeTool` never fired (#126 review: "test teeth"). A tool that blocks until the test drops a
    // file makes the mid-run value observable without a sleep and without a blocking write.
    const gateDir = mkdtempSync(join(tmpdir(), "phoenix-activity-gate-"));
    const flag = join(gateDir, "release");
    const gate = [
      `for i in $(seq 1 300); do`,
      `  [ -f '${flag}' ] && exit 0`,
      `  sleep 0.05`,
      `done`,
      `exit 1`,
    ].join("\n");
    try {
      await withRuntime(async (runtime, faux) => {
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall("bash", { command: gate }), {
            stopReason: "toolUse",
          }),
          fauxAssistantMessage("worker done"),
          fauxAssistantMessage("main acknowledged"),
        ]);
        const spawned = await runtime.spawnSubagent({ task: "Wait on the gate" });
        const observed = await waitFor(async () => {
          const current = (await runtime.sessions()).find((row) => row.key === spawned.key);
          return current?.inFlightTools === 1;
        });
        assert.ok(observed, "a started tool must be visible as in flight, not only as 0 later");
        writeFileSync(flag, "go\n");
        const settled = await waitFor(async () => {
          const current = (await runtime.sessions()).find((row) => row.key === spawned.key);
          return current?.state === "done" || current?.state === "failed";
        });
        assert.ok(settled);
        assert.equal(
          (await runtime.sessions()).find((row) => row.key === spawned.key)?.inFlightTools,
          0,
        );
      }, "session-activity-midflight");
    } finally {
      rmSync(gateDir, { recursive: true, force: true });
    }
  });

  it("counts a real tool round and returns the counter to zero", async () => {
    await withRuntime(async (runtime, faux) => {
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("bash", { command: "echo liveness" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("worker done"),
        fauxAssistantMessage("main acknowledged"),
      ]);
      const spawned = await runtime.spawnSubagent({ task: "Run one shell command" });
      const settled = await waitFor(async () => {
        const current = (await runtime.sessions()).find((row) => row.key === spawned.key);
        return current?.state === "done" || current?.state === "failed";
      });
      assert.ok(settled, "the worker must settle");
      const record = (await runtime.sessions()).find((row) => row.key === spawned.key);
      assert.equal(record?.state, "done", record?.lastError ?? "worker failed");
      assert.equal(record?.inFlightTools, 0, "the tool counter must not leak a finished call");
      const conversation = await runtime.harness.conversation(
        spawned.conversationId,
        BACKGROUND_CONTEXT,
      );
      const page = await conversation?.entries({}, 20, undefined, BACKGROUND_CONTEXT);
      const kinds = (page?.items ?? []).map((item) => item.kind);
      assert.ok(
        kinds.includes("pi.tool-result"),
        "the round must have executed a real tool, not only produced a message",
      );
      assert.ok(
        (record?.lastActivityAt ?? 0) > spawned.createdAt,
        "the hooks must record activity during the run",
      );
    }, "session-activity-round");
  });
});
