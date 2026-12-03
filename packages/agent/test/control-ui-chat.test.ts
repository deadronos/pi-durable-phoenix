import { ControlUiPromptDoc } from "../src/control-ui/prompt-doc.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type {
  ConversationId,
  EntryId,
  NextTaskState,
  RunningTask,
  SubmissionDraft,
  SubmissionId,
  SubmissionRecord,
  TaskId,
  TaskRuntime,
  Tx,
} from "@earendil-works/pi-durable";
import {
  type AgentConfig,
  CONTROL_UI_PROMPT_KEEP_SETTLED,
  type ControlUiPromptRecord,
  ConversationRoleDoc,
  MAIN_SESSION_KEY,
  type UserRole,
} from "@pi-phoenix/core";
import { SessionsDoc } from "../src/sessions/state.ts";
import {
  type ControlUiChatCheckpoint,
  type ControlUiChatInput,
  createControlUiChatTask,
} from "../src/control-ui/chat-task.ts";
import { originOf } from "../src/control-ui/provenance.ts";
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
// Deterministic phase tests: the crash window, with an injected failure and a fake clock.
// ---------------------------------------------------------------------------------------------

type PromptDoc = { requests: Record<string, ControlUiPromptRecord> };
type RoleDoc = { role: UserRole; userId: number };

function promptRecord(overrides: Partial<ControlUiPromptRecord> = {}): ControlUiPromptRecord {
  return {
    requestId: "web:1",
    taskId: "7",
    sessionKey: MAIN_SESSION_KEY,
    source: "browser",
    text: "Check the staging slot",
    settled: false,
    createdAt: 1_000,
    settledAt: null,
    ...overrides,
  };
}

type PhaseRun = {
  prompts: PromptDoc;
  role: RoleDoc;
  states: (NextTaskState<ControlUiChatCheckpoint, null> | undefined)[];
  drafts: SubmissionDraft[];
  submissions: SubmissionRecord[];
  mirrors: { requestId: string; answer: string }[];
  memos: Map<string, unknown>;
  reported: unknown[];
  /** Throw once instead of committing the next terminal state, as a crash before the commit. */
  failTerminalCommit: boolean;
  /** Throw once while writing a memo, as a crash between the mirror and its marker. */
  failMemoWrite: boolean;
};

const CHAT_KIND = ControlUiPromptDoc.definition.kind;
const ROLE_KIND = ConversationRoleDoc.definition.kind;

function phaseFixture(options: {
  conversation?: boolean;
  answer?: string;
  submission?: SubmissionRecord;
  settled?: boolean;
  role?: UserRole;
  /** Seed the prompt record `enqueueControlUiPrompt` writes before the task starts. */
  record?: boolean;
}) {
  let clock = 5_000;
  const run: PhaseRun = {
    prompts: {
      requests:
        options.record === true
          ? { "web:1": promptRecord({ settled: options.settled === true }) }
          : {},
    },
    role: { role: "owner", userId: 12345 },
    states: [],
    drafts: [],
    submissions: options.submission === undefined ? [] : [options.submission],
    mirrors: [],
    memos: new Map(),
    reported: [],
    failTerminalCommit: false,
    failMemoWrite: false,
  };
  let checkpoint = { phase: "admit" } as ControlUiChatCheckpoint;
  const input: ControlUiChatInput = {
    sessionKey: MAIN_SESSION_KEY,
    conversationId: 1 as ConversationId,
    requestId: "web:1",
    text: "Check the staging slot",
    mode: "followUp",
    ...(options.role === undefined ? {} : { role: options.role }),
  };
  const currentTask = (): RunningTask<ControlUiChatInput, ControlUiChatCheckpoint, null> =>
    ({ input, id: 7, state: { status: "running", checkpoint } }) as unknown as RunningTask<
      ControlUiChatInput,
      ControlUiChatCheckpoint,
      null
    >;
  const conversation = {
    id: 1 as ConversationId,
    admit: async (_tx: Tx, draft: SubmissionDraft) => {
      run.drafts.push(draft);
      return 11 as SubmissionId;
    },
  };
  const commit = async (
    change: (
      tx: Tx,
      current: RunningTask<ControlUiChatInput, ControlUiChatCheckpoint, null>,
    ) =>
      | NextTaskState<ControlUiChatCheckpoint, null>
      | undefined
      | Promise<NextTaskState<ControlUiChatCheckpoint, null> | undefined>,
  ) => {
    // A commit applies all or nothing: the callback works on a copy that only lands on success.
    const attempt = structuredClone({ prompts: run.prompts, role: run.role });
    const tx = {
      doc: async (token: { definition: { kind: string } }) => {
        if (token.definition.kind === CHAT_KIND) return attempt.prompts;
        if (token.definition.kind === ROLE_KIND) return attempt.role;
        throw new Error(`unexpected document ${token.definition.kind}`);
      },
      submissionByRequest: async () => run.submissions[0],
      submission: async () => run.submissions[0],
    } as unknown as Tx;
    const state = await change(tx, currentTask());
    if (state?.status === "terminal" && run.failTerminalCommit) {
      run.failTerminalCommit = false;
      throw new Error("storage unavailable");
    }
    run.prompts = attempt.prompts;
    run.role = attempt.role;
    run.states.push(state);
    if (state?.status === "running") checkpoint = state.checkpoint;
  };
  const runtime = {
    taskId: 7 as TaskId,
    conversationId: 1 as ConversationId,
    now: () => clock,
    advance(ms: number) {
      clock += ms;
    },
    conversation: async () => (options.conversation === false ? undefined : conversation),
    commit,
    readSignal: async () =>
      options.settled === false
        ? undefined
        : {
            kind: "value",
            value: {
              id: 11 as SubmissionId,
              conversationId: 1 as ConversationId,
              type: "input",
              status: "done",
              entry: 21 as EntryId,
              answer: 22 as EntryId,
            },
          },
    memo: async (name: string, ...rest: unknown[]) => {
      if (rest.length === 1) return run.memos.get(name);
      if (run.failMemoWrite) {
        run.failMemoWrite = false;
        throw new Error("storage unavailable");
      }
      const winner = run.memos.get(name);
      if (winner !== undefined) return winner;
      run.memos.set(name, rest[0]);
      return rest[0];
    },
    report: (error: unknown) => run.reported.push(error),
  };
  const taskDefinition = createControlUiChatTask({
    readAssistantText: async () => options.answer ?? "Staging slot is healthy.",
    onSettled: async (record, answer) => {
      run.mirrors.push({ requestId: record.requestId, answer });
    },
  });
  // The phase handlers are typed per phase; these tests drive them directly on one checkpoint.
  type PhaseCall = (
    task: RunningTask<ControlUiChatInput, ControlUiChatCheckpoint, null>,
    runtime: TaskRuntime<ControlUiChatInput, ControlUiChatCheckpoint, null, object>,
    context: typeof BACKGROUND_CONTEXT,
  ) => Promise<void>;
  const call = (phase: PhaseCall) =>
    phase(
      currentTask(),
      runtime as unknown as TaskRuntime<ControlUiChatInput, ControlUiChatCheckpoint, null, object>,
      BACKGROUND_CONTEXT,
    );
  return {
    run,
    taskDefinition,
    admit: () => call(taskDefinition.definition.phases.admit as unknown as PhaseCall),
    settled: () => {
      // `admit` may have moved the checkpoint already (the adopted-submission case).
      if (checkpoint.phase === "admit") checkpoint = { phase: "settled", key: "web:1" };
      return call(taskDefinition.definition.phases.settled as unknown as PhaseCall);
    },
  };
}

it("commits a terminal failure instead of faulting when the conversation is gone", async () => {
  const f = phaseFixture({ conversation: false });
  f.run.prompts.requests["web:1"] = promptRecord();

  await f.admit();

  assert.equal(f.run.states.length, 1);
  const state = f.run.states[0]!;
  assert.equal(state.status, "terminal");
  assert.equal(state.status === "terminal" && state.outcome.status, "failed");
  assert.equal(f.run.drafts.length, 0, "nothing is admitted into a conversation that is gone");
  assert.equal(f.run.prompts.requests["web:1"]!.settled, true, "the record leaves retention");
});

it("ends a duplicate admission cleanly instead of faulting on no progress", async () => {
  const f = phaseFixture({
    record: true,
    submission: {
      id: 11 as SubmissionId,
      conversationId: 1 as ConversationId,
      type: "input",
      status: "placed",
      entry: 21 as EntryId,
    } as unknown as SubmissionRecord,
  });

  await f.admit();

  assert.equal(f.run.states.length, 1);
  const state = f.run.states[0]!;
  assert.equal(state.status, "terminal");
  assert.equal(state.status === "terminal" && state.outcome.status, "aborted");
  assert.equal(f.run.drafts.length, 0, "a second turn is never admitted");
  // This task will never answer the request, so the record must not stay in flight (#112
  // review): an unsettled record is never pruned and shows as "pending" forever in the UI.
  assert.equal(f.run.prompts.requests["web:1"]?.settled, true);
});

it("stamps the admitted origin with the role resolved before the task ran", async () => {
  // Reading the role from inside the task materialized a fresh ConversationRoleDoc, whose default
  // is "owner" — a guest's browser turn was attributed to the owner channel (#112 review).
  const f = phaseFixture({ role: "guest" });

  await f.admit();

  const origin = (f.run.drafts[0]?.entry?.data ?? {}) as { role?: string; source?: string };
  assert.equal(origin.role, "guest", "the entry carries the role it was admitted with");
  assert.equal(origin.source, "browser");
});

it("adopts an admission that already settled and mirrors it once", async () => {
  const f = phaseFixture({
    submission: {
      id: 11 as SubmissionId,
      conversationId: 1 as ConversationId,
      type: "input",
      status: "done",
      entry: 21 as EntryId,
      answer: 22 as EntryId,
    } as unknown as SubmissionRecord,
    answer: "Adopted answer.",
  });
  f.run.prompts.requests["web:1"] = promptRecord();

  await f.admit();
  const adopted = f.run.states[0]!;
  assert.equal(adopted.status, "running");
  assert.equal(
    adopted.status === "running" && adopted.checkpoint.phase === "settled",
    true,
    "the settled phase owns the answer",
  );
  assert.equal(f.run.drafts.length, 0);

  await f.settled();
  assert.deepEqual(f.run.mirrors, [{ requestId: "web:1", answer: "Adopted answer." }]);
  assert.equal(f.run.prompts.requests["web:1"]!.settled, true);
  assert.equal(f.run.states.at(-1)?.status, "terminal");
});

it("mirrors before the terminal commit so a crash cannot drop the answer", async () => {
  const f = phaseFixture({});
  f.run.prompts.requests["web:1"] = promptRecord();
  f.run.failTerminalCommit = true;

  await assert.rejects(f.settled(), /storage unavailable/);

  assert.deepEqual(
    f.run.mirrors,
    [{ requestId: "web:1", answer: "Staging slot is healthy." }],
    "the owner channel is written before the task completes",
  );
  assert.equal(
    f.run.prompts.requests["web:1"]!.settled,
    false,
    "the failed commit left the record in flight, so the phase reruns",
  );

  // The rerun must not call the sink again, and must still finish the job.
  await f.settled();
  assert.equal(f.run.mirrors.length, 1, "the task memo keeps the mirror single-shot");
  assert.equal(f.run.prompts.requests["web:1"]!.settled, true);
  assert.equal(f.run.states.at(-1)?.status, "terminal");
});

it("replays an interrupted mirror instead of losing it", async () => {
  const f = phaseFixture({});
  f.run.prompts.requests["web:1"] = promptRecord();
  // Crash between the sink call and its memo: the marker never lands.
  f.run.failMemoWrite = true;

  await assert.rejects(f.settled(), /storage unavailable/);
  assert.equal(f.run.mirrors.length, 1);

  await f.settled();
  assert.equal(
    f.run.mirrors.length,
    2,
    "at-least-once: the replay is safe because the delivery queue dedupes by request id",
  );
  assert.equal(f.run.prompts.requests["web:1"]!.settled, true);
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
