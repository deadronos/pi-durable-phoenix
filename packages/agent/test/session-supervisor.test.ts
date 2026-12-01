import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import {
  type AgentConfig,
  MAIN_SESSION_KEY,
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
