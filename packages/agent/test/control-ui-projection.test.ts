import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { LiveDoc } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MAIN_SESSION_KEY, SessionsDoc, WORKER_SESSION_KEY } from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";

function scenario(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "phx-read-"));
  const dataDir = join(dir, "data");
  const liveDir = join(dir, "blue");
  const stagingDir = join(dir, "green");
  for (const directory of [dataDir, liveDir, stagingDir]) mkdirSync(directory);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const open = () =>
    createPhoenixRuntime({
      config: {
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
      },
      models,
      onSwapRequested: () => undefined,
    });
  return { faux, open };
}

it("projects owner sessions and bounded, redacted transcript pages across a runtime reopen", async (t) => {
  const { faux, open } = scenario(t);
  const secret = "sample-private-credential-1234";
  faux.setResponses([fauxAssistantMessage(`answer Bearer ${secret}`)]);
  let runtime = await open();
  t.after(async () => runtime.close());
  await runtime.prompt("Telegram question", { requestId: "tg:12345:555" });
  await runtime.spawnWarmSubagent({ task: "worker", maxTurns: 1 });
  await runtime.close();
  runtime = await open();

  const sensitiveKey = "agent:main:sk-abcdefghijklmnopqrstuvwxyz1234";
  const unsafeKey = "agent:main:private/path";
  await runtime.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const worker = doc.sessions[WORKER_SESSION_KEY]!;
    worker.state = "done";
    worker.phase = "awaiting-run";
    worker.lastError = `Bearer ${secret}`;
    doc.sessions[sensitiveKey] = { ...worker, key: sensitiveKey, title: "sensitive key row" };
    doc.sessions[unsafeKey] = {
      ...worker,
      key: unsafeKey,
      parentKey: sensitiveKey,
      title: "unsafe key row",
    };
  }, BACKGROUND_CONTEXT);

  const snapshot = await runtime.controlUiSnapshot();
  const main = snapshot.sessions.find((session) => session.key === MAIN_SESSION_KEY)!;
  const worker = snapshot.sessions.find((session) => session.key === WORKER_SESSION_KEY)!;
  assert.equal(worker.parentKey, main.key);
  assert.ok(main.usedTokens > 0);
  assert.equal(worker.phase, null);
  assert.equal("conversationId" in main, false);
  assert.equal("taskId" in worker, false);
  assert.ok(worker.lastError?.includes("[redacted"));
  assert.equal(await runtime.controlUiTranscript("agent:main:missing"), undefined);

  const sensitive = snapshot.sessions.find((session) => session.title === "sensitive key row")!;
  const unsafe = snapshot.sessions.find((session) => session.title === "unsafe key row")!;
  assert.match(sensitive.key, /^agent:main:session-[a-f0-9]{32}$/);
  assert.match(unsafe.key, /^agent:main:session-[a-f0-9]{32}$/);
  assert.equal(unsafe.parentKey, sensitive.key);
  assert.equal(await runtime.controlUiTranscript(sensitiveKey), undefined);
  assert.ok(await runtime.controlUiTranscript(sensitive.key));
  assert.doesNotMatch(JSON.stringify(snapshot), /sk-abcdefghijklmnopqrstuvwxyz1234|private\/path/);

  const page = await runtime.controlUiTranscript(MAIN_SESSION_KEY, { limit: 1 });
  assert.equal(page?.entries.length, 1);
  assert.ok(page.nextBefore);
  assert.match(page.entries[0]!.text, /answer Bearer \[redacted/);
  assert.equal(page.entries[0]!.source, "telegram");
  const earlier = await runtime.controlUiTranscript(MAIN_SESSION_KEY, {
    limit: 1,
    before: page.nextBefore,
  });
  assert.deepEqual(
    earlier?.entries.map(({ source, text, role }) => ({ source, text, role })),
    [{ source: "telegram", text: "Telegram question", role: "user" }],
  );
  assert.doesNotMatch(
    JSON.stringify({ snapshot, page, earlier }),
    /12345:555|sample-private-credential-1234/,
  );
});

it(
  "projects live tool metadata and redacts committed transcript updates",
  { timeout: 5_000 },
  async (t) => {
    const { open, faux } = scenario(t);
    const runtime = await open();
    t.after(() => runtime.close());
    const initial = Promise.withResolvers<string>();
    const update = Promise.withResolvers<string>();
    const transcript = Promise.withResolvers<string>();
    const detach = await runtime.controlUiObserve(MAIN_SESSION_KEY, {
      emit(event) {
        if (event.type === "snapshot") initial.resolve(JSON.stringify(event.data));
        if (
          event.type === "transcript" &&
          event.data.entries.some(({ role }) => role === "assistant")
        ) {
          transcript.resolve(JSON.stringify(event.data));
        }
        if (event.type === "session" && event.data.live.tools.length > 0) {
          update.resolve(JSON.stringify(event.data));
        }
      },
      end: () => undefined,
    });
    assert.ok(detach);
    t.after(detach);
    assert.match(await initial.promise, /agent:main:main/);

    await runtime.root.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, runtime.root.id);
      live.tools = [
        {
          callId: "internal-call-id",
          name: "bash",
          status: "running",
          output: "Bearer sample-private-credential-1234\nretained output",
          droppedLines: 5,
        },
      ];
    }, BACKGROUND_CONTEXT);

    const state = await update.promise;
    assert.match(state, /"name":"bash","status":"running"/);
    assert.match(state, /"droppedLines":5/);
    assert.doesNotMatch(state, /retained output|sample-private-credential-1234|internal-call-id/);

    await runtime.root.commit(async (tx) => {
      delete (await tx.doc(LiveDoc, runtime.root.id)).tools;
    }, BACKGROUND_CONTEXT);
    faux.setResponses([fauxAssistantMessage("answer Bearer sample-private-credential-1234")]);
    await runtime.prompt("Hello", { requestId: "tg:12345:555" });
    const committed = await transcript.promise;
    assert.match(committed, /answer Bearer \[redacted/);
    assert.doesNotMatch(committed, /sample-private-credential-1234/);
  },
);
