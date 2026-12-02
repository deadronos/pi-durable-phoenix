import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import {
  type AgentConfig,
  MAIN_SESSION_KEY,
  readAuditEvents,
  SessionMessagesDoc,
  type SessionRecord,
  SessionLeaseDoc,
  SessionsDoc,
  SubagentReportsDoc,
} from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";

export function makeTempConfig(rootDir: string): AgentConfig {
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

function makeModels() {
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

async function open(
  config: AgentConfig,
  models: ReturnType<typeof createModels>,
): Promise<Runtime> {
  return createPhoenixRuntime({ config, models, onSwapRequested: () => undefined });
}

async function seedRecord(
  runtime: Runtime,
  key: string,
  over: Partial<SessionRecord>,
): Promise<void> {
  await runtime.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const template = doc.sessions[MAIN_SESSION_KEY];
    assert.ok(template);
    doc.sessions[key] = { ...template, key, kind: "task", ...over };
  }, BACKGROUND_CONTEXT);
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

async function recordOf(runtime: Runtime, key: string): Promise<SessionRecord | undefined> {
  return (await runtime.sessions()).find((row) => row.key === key);
}

describe("Session boot sweep (#126)", () => {
  it("marks sessions left running by a dead process failed, keeps their accounting and reports why", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-boot-sweep-"));
    try {
      const config = makeTempConfig(dir);
      const first = makeModels();
      first.faux.setResponses([
        fauxAssistantMessage("main reads the sweep report"),
        fauxAssistantMessage("main acknowledged"),
      ]);
      const boot = await open(config, first.models);
      const wedged = "agent:main:subagent-batch1-security";
      await seedRecord(boot, wedged, {
        state: "running",
        phase: "awaiting-run",
        taskId: "7",
        turns: 3,
        usedTokens: 19_200_000,
        costUsd: 0.14,
        costKnown: true,
        lastSummary: "pushed the second commit, then went quiet",
        lastActivityAt: Date.now() - 82 * 60_000,
        inFlightTools: 0,
      });
      await seedRecord(boot, "agent:main:subagent-waiting", {
        state: "waiting",
        phase: "awaiting-run",
        taskId: "8",
        turns: 1,
      });
      await seedRecord(boot, "agent:main:subagent-finished", {
        state: "done",
        phase: null,
        taskId: "9",
        turns: 4,
        lastSummary: "finished before the restart",
      });
      await boot.harness.commit(async (tx) => {
        const lease = await tx.doc(SessionLeaseDoc);
        lease.lease = {
          holder: wedged,
          acquiredAt: Date.now() - 60_000,
          renewedAt: Date.now() - 60_000,
          expiresAt: Date.now() + 60_000,
        };
      }, BACKGROUND_CONTEXT);
      await boot.close();

      const second = makeModels();
      second.faux.setResponses([fauxAssistantMessage("main reads the sweep report")]);
      const reopened = await open(config, second.models);
      try {
        const swept = await recordOf(reopened, wedged);
        assert.equal(swept?.state, "failed");
        assert.equal(swept?.phase, null, "a terminal write must not leave a phase behind");
        assert.equal(swept?.lastError, "interrupted by restart while running");
        assert.equal(swept?.turns, 3, "the work that did happen is not erased");
        assert.equal(swept?.usedTokens, 19_200_000);
        assert.equal(swept?.costUsd, 0.14);
        assert.equal(swept?.lastSummary, "pushed the second commit, then went quiet");
        assert.equal(swept?.inFlightTools, 0);
        assert.equal(
          (await reopened.leaseStatus()).holder,
          null,
          "an orphan's lease must not block the next worker",
        );

        const waiting = await recordOf(reopened, "agent:main:subagent-waiting");
        assert.equal(waiting?.state, "failed");
        assert.equal(waiting?.lastError, "interrupted by restart while waiting");

        const finished = await recordOf(reopened, "agent:main:subagent-finished");
        assert.equal(finished?.state, "done", "a settled row is not evidence of a lost process");
        assert.equal(finished?.lastSummary, "finished before the restart");

        // The reclaim is never silent: the report a settle would have delivered is admitted.
        await reopened.harness.commit(async (tx) => {
          const reports = await tx.doc(SubagentReportsDoc);
          const report = reports.reports[`${wedged}:task:7:sweep`];
          assert.ok(report, "the sweep must queue a report");
          assert.equal(report.status, "failed");
          assert.match(report.summary, /interrupted by restart/);
          assert.ok(report.deliveredAt, "the report must be admitted, not only stored");
          const submission = await tx.submissionByRequest(
            ROOT_CONVERSATION_ID,
            `report:${report.id}`,
          );
          assert.ok(submission, "the parent must receive the sweep report");
        }, BACKGROUND_CONTEXT);

        // Idempotent: a second sweep finds nothing to do and duplicates no report.
        const again = await reopened.sweepOrphanedSessions();
        assert.deepEqual(again, { swept: [], reports: 0 });
      } finally {
        await reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Session supervisor tick (#126)", () => {
  it("nudges an idle session and reclaims a wedged one with a report that says why", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-supervisor-tick-"));
    try {
      const config = makeTempConfig(dir);
      const { faux, models } = makeModels();
      faux.setResponses([
        fauxAssistantMessage("supervisor: I am still here"),
        fauxAssistantMessage("ack"),
      ]);
      const runtime = await open(config, models);
      const now = Date.now();
      const minute = 60_000;
      const nudgedKey = "agent:main:subagent-quiet-for-six-minutes";
      const wedgedKey = "agent:main:subagent-batch1-security";
      await seedRecord(runtime, nudgedKey, {
        state: "running",
        phase: "awaiting-run",
        taskId: "41",
        lastActivityAt: now - 6 * minute,
        inFlightTools: 0,
        nudges: 0,
        lastNudgedAt: null,
      });
      await seedRecord(runtime, wedgedKey, {
        state: "running",
        phase: "awaiting-run",
        taskId: "42",
        turns: 1,
        usedTokens: 19_200_000,
        costUsd: 0.14,
        lastSummary: "pushed the branch, then went quiet",
        lastActivityAt: now - 20 * minute,
        inFlightTools: 0,
        nudges: 2,
        lastNudgedAt: now - 10 * minute,
      });

      const result = await runtime.supervisorTick(now);
      assert.deepEqual(result.nudged, [nudgedKey]);
      assert.deepEqual(result.reclaimed, [wedgedKey]);

      const nudged = await recordOf(runtime, nudgedKey);
      assert.equal(nudged?.state, "running", "a nudge is not a decision");
      assert.equal(nudged?.nudges, 1);
      assert.equal(nudged?.lastNudgedAt, now);
      const conversation = await runtime.harness.conversation(
        nudged?.conversationId ?? 0,
        BACKGROUND_CONTEXT,
      );
      const page = await conversation?.entries({}, 10, undefined, BACKGROUND_CONTEXT);
      assert.ok(
        page?.items.some((item) => JSON.stringify(item).includes("session supervisor")),
        "the nudge must be delivered into the session's conversation",
      );

      const wedged = await recordOf(runtime, wedgedKey);
      assert.equal(wedged?.state, "failed");
      assert.equal(wedged?.lastError, "wedged: idle 20m, no in-flight tool, no state change");
      assert.equal(wedged?.phase, null);
      assert.equal(wedged?.turns, 1, "reclaiming does not erase what the session did");
      assert.equal(wedged?.usedTokens, 19_200_000);
      assert.equal(wedged?.costUsd, 0.14);
      assert.equal(wedged?.lastSummary, "pushed the branch, then went quiet");

      // A reclaim is never silent: the report is admitted, not merely stored.
      await runtime.harness.commit(async (tx) => {
        const reports = await tx.doc(SubagentReportsDoc);
        const report = reports.reports[`${wedgedKey}:task:42:reclaim`];
        assert.ok(report, "the reclaim must queue a report");
        assert.equal(report.status, "failed");
        assert.equal(
          report.summary,
          "Stopped: wedged: idle 20m, no in-flight tool, no state change",
        );
        assert.ok(report.deliveredAt);
        const submission = await tx.submissionByRequest(
          ROOT_CONVERSATION_ID,
          `report:${report.id}`,
        );
        assert.ok(submission, "the parent conversation must receive the reclaim report");
      }, BACKGROUND_CONTEXT);

      // Both decisions are audited.
      const audit = readAuditEvents(join(config.dataDir, "deploy-history.jsonl"), 10).filter(
        (event) => event.type === "session",
      );
      assert.deepEqual(
        audit.map((event) => (event.details as { action?: string } | undefined)?.action),
        ["reclaim", "nudge"],
      );

      // Idempotent: the next pass over the same clock finds nothing to do for the reclaimed row.
      const again = await runtime.supervisorTick(now);
      assert.deepEqual(again.reclaimed, []);
      assert.deepEqual(again.nudged, []);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never nudges a session with a tool in flight, however long the idle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-supervisor-inflight-"));
    try {
      const config = makeTempConfig(dir);
      const { models } = makeModels();
      const runtime = await open(config, models);
      const now = Date.now();
      const busyKey = "agent:main:subagent-running-a-two-hour-test";
      await seedRecord(runtime, busyKey, {
        state: "running",
        phase: "awaiting-run",
        taskId: "43",
        lastActivityAt: now - 120 * 60_000,
        inFlightTools: 1,
        nudges: 0,
      });

      const result = await runtime.supervisorTick(now);
      assert.deepEqual(result.nudged, []);
      const busy = await recordOf(runtime, busyKey);
      assert.equal(busy?.state, "running", "work in flight is not a wedge");
      assert.equal(busy?.nudges, 0);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("acts on nothing when the config disables it", async () => {
    // The pure decision is tested in core; this proves the runtime path honours `enabled` — i.e. the
    // assertions in the other tests are not passing by accident.
    const dir = mkdtempSync(join(tmpdir(), "phoenix-supervisor-disabled-"));
    try {
      const config = makeTempConfig(dir);
      const { models } = makeModels();
      const first = await open(config, models);
      const configPath = join(config.dataDir, "phoenix.config.json");
      const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
      parsed.sessions = { supervisor: { enabled: false } };
      writeFileSync(configPath, JSON.stringify(parsed, null, 2));
      await first.close();

      const runtime = await open(config, models);
      assert.equal(runtime.configStore.get().sessions?.supervisor?.enabled, false);
      const now = Date.now();
      const key = "agent:main:subagent-wedged-but-unwatched";
      await seedRecord(runtime, key, {
        state: "running",
        taskId: "44",
        lastActivityAt: now - 20 * 60_000,
        inFlightTools: 0,
        nudges: 2,
      });
      const result = await runtime.supervisorTick(now);
      assert.deepEqual(result, { nudged: [], reclaimed: [] });
      assert.equal((await recordOf(runtime, key))?.state, "running");
      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Inter-session messaging (#128)", () => {
  it("lets a child message its parent mid-run, attributed as a subagent message", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-session-message-"));
    try {
      const config = makeTempConfig(dir);
      const { faux, models } = makeModels();
      faux.setResponses([
        // The child speaks mid-run, before its run settles.
        fauxAssistantMessage(
          fauxToolCall("session_send", { to: "parent", message: "Two ways to fix this: which?" }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("worker done"),
        fauxAssistantMessage("main answered the worker"),
        fauxAssistantMessage("main acknowledged"),
      ]);
      const runtime = await open(config, models);
      const spawned = await runtime.spawnSubagent({ task: "Ask before choosing" });
      const settled = await waitFor(async () => {
        const current = await recordOf(runtime, spawned.key);
        return current?.state === "done" || current?.state === "failed";
      });
      assert.ok(settled, "the worker must settle");

      await runtime.harness.commit(async (tx) => {
        const doc = await tx.doc(SessionMessagesDoc);
        const sent = Object.values(doc.messages).filter((message) => message.from === spawned.key);
        assert.equal(sent.length, 1, "one message per send");
        const message = sent[0]!;
        assert.equal(message.to, MAIN_SESSION_KEY);
        assert.equal(message.hops, 1);
        assert.equal(message.body, "Two ways to fix this: which?");
        assert.ok(message.deliveredAt, "delivery must be recorded in the same commit");
        // Idempotent delivery: the request id is derived from sender + sequence.
        assert.equal(message.id, `${spawned.key}:1`);
        const submission = await tx.submissionByRequest(ROOT_CONVERSATION_ID, `msg:${message.id}`);
        assert.ok(submission, "the message must be admitted into the parent conversation");
        assert.ok(submission.entry !== undefined);
        const entry = await tx.entry(submission.entry);
        // #128 rule 3: the origin is stamped by the admit path, so a child cannot forge a turn.
        assert.deepEqual(
          {
            source: (entry?.data as { source?: string } | undefined)?.source,
            sessionKey: (entry?.data as { sessionKey?: string } | undefined)?.sessionKey,
          },
          { source: "subagent", sessionKey: spawned.key },
        );
      }, BACKGROUND_CONTEXT);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns 'no reply yet' on a timeout instead of blocking, and can read an inbox", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-session-message-reply-"));
    try {
      const config = makeTempConfig(dir);
      const { models } = makeModels();
      const runtime = await open(config, models);
      const spawned = await runtime.spawnSubagent({ task: "Wait quietly" });
      const mainRecord = (await runtime.sessions()).find((row) => row.key === MAIN_SESSION_KEY);
      assert.ok(mainRecord);

      // Sibling → sibling, with a 120 ms reply wait that nobody answers.
      const started = Date.now();
      const sent = await runtime.sendSessionMessage({
        fromConversationId: spawned.conversationId,
        to: "agent:main:main",
        body: "ping",
        replyWithinMs: 120,
      });
      assert.equal(sent.ok, true, sent.ok ? "" : sent.error);
      if (!sent.ok) return;
      assert.equal(sent.reply, null, "a timeout is a normal return value, not an error");
      assert.ok(Date.now() - started < 5_000, "the wait is capped");

      const inbox = await runtime.readSessionInbox({ conversationId: mainRecord.conversationId });
      assert.equal(inbox.key, MAIN_SESSION_KEY);
      assert.deepEqual(
        inbox.messages.map((message) => message.body),
        ["ping"],
      );
      const again = await runtime.readSessionInbox({ conversationId: mainRecord.conversationId });
      assert.equal(again.messages.length, 0, "reading the inbox marks messages read");

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a hop-limited or over-budget message and audits the refusal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-session-message-budget-"));
    try {
      const config = makeTempConfig(dir);
      const { models } = makeModels();
      const runtime = await open(config, models);
      const spawned = await runtime.spawnSubagent({ task: "Talk too much" });
      const mainRecord = (await runtime.sessions()).find((row) => row.key === MAIN_SESSION_KEY);
      assert.ok(mainRecord);

      // A chain that already used up the hop budget.
      await runtime.harness.commit(async (tx) => {
        const doc = await tx.doc(SessionMessagesDoc);
        doc.messages["chain"] = {
          id: "chain",
          from: MAIN_SESSION_KEY,
          to: spawned.key,
          body: "third hop",
          hops: 3,
          createdAt: Date.now() - 1_000,
          deliveredAt: Date.now() - 1_000,
          readAt: null,
        };
      }, BACKGROUND_CONTEXT);
      const hopBlocked = await runtime.sendSessionMessage({
        fromConversationId: spawned.conversationId,
        to: "parent",
        body: "one more hop",
      });
      assert.equal(hopBlocked.ok, false);
      assert.match(hopBlocked.ok ? "" : hopBlocked.error, /Hop limit reached/);

      // A sender that spent its message budget (a second session: the hop chain above would
      // shadow the budget check, and each refusal must be proven on its own).
      const chatty = await runtime.spawnSubagent({ task: "Talk too much" });
      await runtime.harness.commit(async (tx) => {
        const doc = await tx.doc(SessionMessagesDoc);
        for (let seq = 0; seq < 20; seq += 1) {
          const id = `${chatty.key}:bulk-${String(seq)}`;
          doc.messages[id] = {
            id,
            from: chatty.key,
            to: MAIN_SESSION_KEY,
            body: "chatter",
            hops: 1,
            createdAt: Date.now(),
            deliveredAt: Date.now(),
            readAt: null,
          };
        }
      }, BACKGROUND_CONTEXT);
      const budgetBlocked = await runtime.sendSessionMessage({
        fromConversationId: chatty.conversationId,
        to: "parent",
        body: "still talking",
      });
      assert.equal(budgetBlocked.ok, false);
      assert.match(budgetBlocked.ok ? "" : budgetBlocked.error, /Message budget exhausted/);

      const audit = readAuditEvents(join(config.dataDir, "deploy-history.jsonl"), 10).filter(
        (event) => (event.details as { action?: string } | undefined)?.action === "message-blocked",
      );
      assert.equal(audit.length, 2, "each refusal is audited");

      // A conversation that is not a session has no address to send from.
      const outsider = await runtime.sendSessionMessage({
        fromConversationId: (mainRecord.conversationId +
          500_000) as typeof mainRecord.conversationId,
        to: spawned.key,
        body: "hello",
      });
      assert.equal(outsider.ok, false);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
