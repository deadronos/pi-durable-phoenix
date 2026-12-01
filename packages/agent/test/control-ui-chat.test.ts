import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  type AgentConfig,
  CONTROL_UI_PROMPT_KEEP_SETTLED,
  type ControlUiPromptRecord,
  ControlUiPromptDoc,
  MAIN_SESSION_KEY,
  SessionsDoc,
} from "@pi-phoenix/core";
import { originOf } from "../src/control-ui-provenance.ts";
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
  return { runtime, mirrors, faux };
}

async function waitForSettled(
  runtime: Awaited<ReturnType<typeof boot>>["runtime"],
  requestId: string,
) {
  // Polling reads compete with the task's own commits for the harness line; a modest interval
  // keeps the wait from starving the work it is waiting for when the prompt document is large.
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const doc = await runtime.harness.snapshot(ControlUiPromptDoc, BACKGROUND_CONTEXT);
    const record = doc?.requests[requestId];
    if (record?.settled === true) return record;
    await new Promise((resolve) => setTimeout(resolve, 50));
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

// ---------------------------------------------------------------------------------------------
// Wiring parity with runtime.prompt(), retention and public-key resolution.
// ---------------------------------------------------------------------------------------------

it("configures the conversation and stamps the origin for a browser turn", async (t) => {
  const { runtime } = await boot(t);
  const { AgentDoc, ROOT_CONVERSATION_ID } = await import("@earendil-works/pi-durable");
  // Drift the stored agent change away from the hot-reloaded config, as a stale turn would leave
  // it: without the configure() step a browser prompt would keep the drifted values.
  await runtime.harness.commit(async (tx) => {
    const agent = await tx.doc(AgentDoc, ROOT_CONVERSATION_ID);
    agent.cwd = "/tmp/stale-cwd";
    agent.maxTurns = 1;
    agent.thinkingLevel = "low";
  }, BACKGROUND_CONTEXT);

  await runtime.enqueueControlUiPrompt({
    sessionKey: MAIN_SESSION_KEY,
    requestId: "web:parity-1",
    text: "Check the deploy",
    mode: "followUp",
  });
  await waitForSettled(runtime, "web:parity-1");

  const agent = await runtime.harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
  assert.equal(agent?.cwd, runtime.config.stagingDir, "the turn ran with the configured cwd");
  assert.equal(agent?.thinkingLevel, undefined, "the thinking level follows the config again");
  assert.equal(agent?.maxTurns, undefined, "an owner conversation has no turn cap");

  // #76/#112: the model-facing text carries the origin; the entry data names the channel too.
  const conversation = await runtime.harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
  const page = await conversation!.entries({}, 50, undefined, BACKGROUND_CONTEXT);
  const input = page.items.find((entry) => {
    const message = entry.model?.[0];
    return message?.role === "user" && JSON.stringify(message.content).includes("Check the deploy");
  });
  assert.ok(input, "the prompt is in the transcript");
  const text = JSON.stringify(input.model?.[0]?.content);
  assert.match(text, /\[from user:owner via browser\] Check the deploy/);
  assert.deepEqual(originOf(input), { source: "browser", role: "owner" });
});

it("reloads the hot zone for a browser turn like a Telegram turn", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-hot-parity-"));
  // The hot zone must live inside the repo so a hot module resolves its bare imports.
  const liveDir = join(import.meta.dirname, `tmp-live-${String(process.pid)}`);
  mkdirSync(join(liveDir, "packages", "agent", "src", "hot"), { recursive: true });
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(liveDir, { recursive: true, force: true });
  });
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage("Hot module live.")]);
  const runtime = await createPhoenixRuntime({
    config: { ...makeTempConfig(dir), liveDir },
    models,
    onSwapRequested: () => undefined,
  });
  t.after(() => runtime.close());
  assert.deepEqual(runtime.hotZoneStatus().installed, []);

  writeFileSync(
    join(liveDir, "packages", "agent", "src", "hot", "parity-tool.ts"),
    `import { defineExtension } from "@earendil-works/pi-durable";

export default defineExtension({ name: "parity-hot", tools: [] });
`,
  );

  await runtime.enqueueControlUiPrompt({
    sessionKey: MAIN_SESSION_KEY,
    requestId: "web:hot-1",
    text: "Pick up the new tool",
    mode: "followUp",
  });
  await waitForSettled(runtime, "web:hot-1");

  const status = runtime.hotZoneStatus();
  assert.deepEqual(status.errors, []);
  assert.deepEqual(status.installed, ["parity-hot"], "the hot zone reloaded before the turn");
});

it("resolves a public session alias for a browser prompt", async (t) => {
  const { runtime } = await boot(t);
  const stored = "agent:main:sk-abcdefghijklmnopqrstuvwxyz1234";
  await runtime.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const main = doc.sessions[MAIN_SESSION_KEY]!;
    doc.sessions[stored] = {
      ...main,
      key: stored,
      kind: "chat",
      title: "aliased chat",
      taskId: null,
    };
  }, BACKGROUND_CONTEXT);

  const snapshot = await runtime.controlUiSnapshot();
  const alias = snapshot.sessions.find((session) => session.title === "aliased chat")!.key;
  assert.match(alias, /^agent:main:session-[a-f0-9]{32}$/);

  const result = await runtime.enqueueControlUiPrompt({
    sessionKey: alias,
    requestId: "web:alias-1",
    text: "Prompt through the alias",
    mode: "followUp",
  });
  assert.equal(result.sessionKey, alias, "the prompt record keeps the public key");
  await waitForSettled(runtime, "web:alias-1");
  const record = (await runtime.harness.snapshot(ControlUiPromptDoc, BACKGROUND_CONTEXT))!.requests[
    "web:alias-1"
  ]!;
  assert.equal(record.sessionKey, alias);
  assert.equal(record.settled, true);
});

it("bounds the prompt document as prompts settle", async (t) => {
  const { runtime, faux } = await boot(t);
  const settledAt = Date.now();
  await runtime.harness.commit(async (tx) => {
    const doc = await tx.doc(ControlUiPromptDoc);
    for (let index = 0; index < CONTROL_UI_PROMPT_KEEP_SETTLED + 5; index += 1) {
      doc.requests[`web:old-${String(index)}`] = {
        requestId: `web:old-${String(index)}`,
        taskId: "1",
        sessionKey: MAIN_SESSION_KEY,
        source: "browser",
        text: `old prompt ${String(index)}`,
        settled: true,
        createdAt: settledAt + index,
        settledAt: settledAt + index,
      };
    }
    doc.requests["web:live"] = {
      requestId: "web:live",
      taskId: "2",
      sessionKey: MAIN_SESSION_KEY,
      source: "browser",
      text: "still in flight",
      settled: false,
      createdAt: settledAt,
      settledAt: null,
    };
  }, BACKGROUND_CONTEXT);

  faux.setResponses([fauxAssistantMessage("Bounded.")]);
  await runtime.enqueueControlUiPrompt({
    sessionKey: MAIN_SESSION_KEY,
    requestId: "web:new",
    text: "A new prompt",
    mode: "followUp",
  });
  await waitForSettled(runtime, "web:new");

  const requests = (await runtime.harness.snapshot(ControlUiPromptDoc, BACKGROUND_CONTEXT))!
    .requests;
  const settled = Object.values(requests).filter((record) => record.settled);
  assert.equal(
    settled.length,
    CONTROL_UI_PROMPT_KEEP_SETTLED,
    "settled prompts beyond the retention bound are dropped",
  );
  assert.ok(requests["web:new"], "the new prompt is kept");
  assert.ok(requests["web:live"], "an in-flight prompt is never pruned");
  assert.equal(requests["web:old-0"], undefined, "the oldest settled prompt went first");
  assert.ok(requests[`web:old-${String(CONTROL_UI_PROMPT_KEEP_SETTLED + 4)}`], "newest kept");
});
