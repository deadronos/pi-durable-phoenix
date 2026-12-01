import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  type AgentConfig,
  type ControlUiPromptRecord,
  ControlUiPromptDoc,
  MAIN_SESSION_KEY,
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

async function boot(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-control-ui-chat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage("Staging slot is healthy."),
    fauxAssistantMessage("Planning notes saved."),
  ]);
  const mirrors: { record: ControlUiPromptRecord; answer: string }[] = [];
  const runtime = await createPhoenixRuntime({
    config: makeTempConfig(dir),
    models,
    onSwapRequested: () => undefined,
    onControlUiSettled: async (record, answer) => {
      mirrors.push({ record, answer });
    },
  });
  t.after(() => runtime.close());
  return { runtime, mirrors };
}

async function waitForSettled(
  runtime: Awaited<ReturnType<typeof boot>>["runtime"],
  requestId: string,
) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const doc = await runtime.harness.snapshot(ControlUiPromptDoc, BACKGROUND_CONTEXT);
    const record = doc?.requests[requestId];
    if (record?.settled === true) return record;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`prompt ${requestId} did not settle`);
}

async function transcriptTexts(runtime: Awaited<ReturnType<typeof boot>>["runtime"], key: string) {
  const page = await runtime.controlUiTranscript(key, {});
  assert.ok(page !== undefined);
  return page.entries.map((entry) => entry.text);
}

it("admits a Shared Main prompt once and mirrors the settled answer", async (t) => {
  const { runtime, mirrors } = await boot(t);
  const request = {
    sessionKey: MAIN_SESSION_KEY,
    requestId: "web:main-1",
    text: "Check the staging slot",
    mode: "followUp" as const,
  };

  const first = await runtime.enqueueControlUiPrompt(request);
  const again = await runtime.enqueueControlUiPrompt(request);
  assert.match(first.taskId, /^\d+$/);
  assert.equal(again.taskId, first.taskId);
  assert.equal(first.sessionKey, MAIN_SESSION_KEY);

  const record = await waitForSettled(runtime, request.requestId);
  assert.equal(record.source, "browser");
  assert.equal(mirrors.length, 1);
  assert.equal(mirrors[0]!.record.text, request.text);
  assert.match(mirrors[0]!.answer, /Staging slot is healthy\./);

  const texts = await transcriptTexts(runtime, MAIN_SESSION_KEY);
  assert.equal(texts.filter((text) => text === request.text).length, 1);
});

it("admits an independent chat prompt to its own conversation", async (t) => {
  const { runtime, mirrors } = await boot(t);
  const chat = await runtime.createChatSession({ title: "Planning" });

  const result = await runtime.enqueueControlUiPrompt({
    sessionKey: chat.key,
    requestId: "web:chat-1",
    text: "Draft the planning notes",
    mode: "followUp",
  });
  assert.equal(result.sessionKey, chat.key);
  await waitForSettled(runtime, "web:chat-1");
  assert.equal(mirrors.length, 1);

  assert.ok(
    (await transcriptTexts(runtime, chat.key)).includes("Draft the planning notes"),
    "the chat conversation keeps the prompt",
  );
  assert.ok(
    !(await transcriptTexts(runtime, MAIN_SESSION_KEY)).includes("Draft the planning notes"),
    "Shared Main stays untouched",
  );
});

it("admits an explicit steer and reports the mutation capabilities", async (t) => {
  const { runtime } = await boot(t);
  assert.deepEqual(runtime.controlUiCapabilities(), {
    sessionsRead: true,
    transcriptRead: true,
    events: true,
    prompts: true,
    steer: true,
    cancel: true,
    compact: true,
    approvals: true,
  });

  await runtime.enqueueControlUiPrompt({
    sessionKey: MAIN_SESSION_KEY,
    requestId: "web:steer-1",
    text: "Steer toward the deploy logs",
    mode: "steer",
  });
  await waitForSettled(runtime, "web:steer-1");
  assert.equal(
    (await transcriptTexts(runtime, MAIN_SESSION_KEY)).filter(
      (text) => text === "Steer toward the deploy logs",
    ).length,
    1,
  );
  await assert.rejects(
    runtime.enqueueControlUiPrompt({
      sessionKey: "agent:main:chat-missing",
      requestId: "web:missing-1",
      text: "Nowhere",
      mode: "followUp",
    }),
    /Unknown session/,
  );
});
