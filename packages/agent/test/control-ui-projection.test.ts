import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { LiveDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MAIN_SESSION_KEY, WORKER_SESSION_KEY } from "@pi-phoenix/core";
import { SessionsDoc } from "../src/sessions/state.ts";
import { ApprovalsDoc } from "../src/approvals.ts";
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

  // #126 review P0-1: the worker was mid-run when the process closed, so its durable task is live.
  // A reopen must not sweep it — the harness resumes that run — so the row keeps its claim, its
  // accounting and a real outcome instead of a false "interrupted by restart".
  const afterBoot = (await runtime.sessions()).find((row) => row.key === WORKER_SESSION_KEY);
  assert.equal(afterBoot?.state, "running", "a row whose task can still resume is not swept");
  assert.doesNotMatch(afterBoot?.lastError ?? "", /interrupted by restart/);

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

  const page = await runtime.controlUiTranscript(MAIN_SESSION_KEY, { limit: 50 });
  assert.ok((page?.entries.length ?? 0) > 0);
  assert.ok((page?.entries ?? []).some((entry) => /answer Bearer \[redacted/.test(entry.text)));
  const ownerTurn = (page?.entries ?? []).find((entry) => entry.text === "Telegram question");
  assert.equal(ownerTurn?.source, "telegram");
  // Bounded pages still work, and nothing secret leaks through either page.
  const earlier = await runtime.controlUiTranscript(MAIN_SESSION_KEY, {
    limit: 1,
    before: page?.nextBefore ?? undefined,
  });
  assert.ok((earlier?.entries.length ?? 0) <= 1);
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

type ApprovalSeed = { taskId: number; requestId: string };

async function seedSleepingTools(
  runtime: Awaited<ReturnType<ReturnType<typeof scenario>["open"]>>,
  seeds: { conversationId: number; callId: string; approval: ApprovalSeed; summary: string }[],
) {
  await runtime.harness.commit(async (tx) => {
    const approvals = await tx.doc(ApprovalsDoc);
    for (const seed of seeds) {
      const live = await tx.doc(LiveDoc, seed.conversationId as never);
      live.tools = [
        {
          callId: seed.callId,
          name: "bash",
          status: "sleeping",
          taskId: seed.approval.taskId as never,
        },
      ];
      approvals.pending[seed.approval.requestId] = {
        requestId: seed.approval.requestId,
        taskId: seed.approval.taskId as never,
        signalKey: seed.approval.requestId,
        toolName: "bash",
        summary: seed.summary,
        expiresAt: Date.now() + 60_000,
        createdAt: Date.now(),
        notified: true,
      };
    }
  }, BACKGROUND_CONTEXT);
}

/** Collect `session` frames until `predicate` holds for the latest one. */
function sessionFrames(
  runtime: Awaited<ReturnType<ReturnType<typeof scenario>["open"]>>,
  key: string,
) {
  const frames: { status: string; approvals: { requestId: string }[] }[] = [];
  const waiters: (() => void)[] = [];
  let detach: (() => void) | undefined;
  const ready = runtime
    .controlUiObserve(key, {
      emit(event) {
        if (event.type !== "session") return;
        frames.push(
          event.data.live as unknown as { status: string; approvals: { requestId: string }[] },
        );
        for (const waiter of waiters.splice(0)) waiter();
      },
      end: () => undefined,
    })
    .then((value) => {
      detach = value;
    });
  return {
    ready,
    frames,
    stop: () => detach?.(),
    async until(predicate: () => boolean, what: string): Promise<void> {
      const deadline = Date.now() + 5_000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          setTimeout(resolve, 50);
        });
      }
    },
  };
}

it("projects only the selected conversation's approvals", async (t) => {
  const { open } = scenario(t);
  const runtime = await open();
  t.after(() => runtime.close());
  const chat = await runtime.createChatSession({ title: "Other work" });
  await seedSleepingTools(runtime, [
    {
      conversationId: ROOT_CONVERSATION_ID,
      callId: "root-call",
      approval: { taskId: 901, requestId: "root-req" },
      summary: "root command",
    },
    {
      conversationId: chat.conversationId,
      callId: "chat-call",
      approval: { taskId: 902, requestId: "chat-req" },
      summary: "chat command",
    },
  ]);

  const main = sessionFrames(runtime, MAIN_SESSION_KEY);
  t.after(main.stop);
  await main.ready;
  await main.until(() => main.frames.length > 0, "the first session frame");
  const latest = main.frames.at(-1)!;
  assert.equal(latest.status, "approval");
  assert.deepEqual(
    latest.approvals?.map(({ requestId }) => requestId),
    ["root-req"],
    "another conversation's approval is not actionable here",
  );

  const other = sessionFrames(runtime, chat.key);
  t.after(other.stop);
  await other.ready;
  await other.until(() => other.frames.length > 0, "the chat frame");
  assert.deepEqual(
    other.frames.at(-1)!.approvals?.map(({ requestId }) => requestId),
    ["chat-req"],
  );
});

it("streams an approval that arrives while the view is open", { timeout: 10_000 }, async (t) => {
  const { open } = scenario(t);
  const runtime = await open();
  t.after(() => runtime.close());
  await runtime.harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
    live.tools = [{ callId: "root-call", name: "bash", status: "sleeping", taskId: 901 as never }];
  }, BACKGROUND_CONTEXT);

  const stream = sessionFrames(runtime, MAIN_SESSION_KEY);
  t.after(stream.stop);
  await stream.ready;
  await stream.until(
    () => stream.frames.some((frame) => frame.status === "waiting"),
    "the sleeping tool frame",
  );
  assert.equal(stream.frames.at(-1)!.approvals, undefined);

  await runtime.harness.commit(async (tx) => {
    const approvals = await tx.doc(ApprovalsDoc);
    approvals.pending["root-req"] = {
      requestId: "root-req",
      taskId: 901 as never,
      signalKey: "root-req",
      toolName: "bash",
      summary: "rm -rf /tmp/scratch",
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
      notified: true,
    };
  }, BACKGROUND_CONTEXT);

  await stream.until(
    () => stream.frames.at(-1)?.approvals?.length === 1,
    "the approval frame, observed rather than polled",
  );
  assert.equal(stream.frames.at(-1)!.status, "approval");
});
