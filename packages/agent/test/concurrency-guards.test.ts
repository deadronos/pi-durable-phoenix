import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  type ConversationId,
  createRegistry,
  type Extension,
  type Registry,
} from "@earendil-works/pi-durable";
import { MAIN_SESSION_KEY, type SessionRecord } from "@pi-phoenix/core";
import { PluginManager } from "../src/plugins.ts";
import { createPhoenixRuntime } from "../src/runtime.ts";
import { createSubagentTask, SessionManager } from "../src/sessions.ts";
import { pruneSessionsImpl } from "../src/sessions/maintenance.ts";
import { SessionsDoc, SubagentReportsDoc } from "../src/sessions/state.ts";
import { makeTempConfig } from "./sessions-test-support.ts";

const DAY_MS = 86_400_000;

function makeSessionManager(
  runtime: Awaited<ReturnType<typeof createPhoenixRuntime>>,
  config: ReturnType<typeof makeTempConfig>,
  overrides: { maxConcurrent?: number } = {},
): SessionManager {
  return new SessionManager({
    harness: runtime.harness,
    registry: createRegistry(),
    defaultModel: { provider: "faux", modelId: "faux-1" },
    defaultPersona: "phoenix",
    ownerUserId: config.allowedTelegramUserId,
    stagingDir: config.stagingDir,
    maxConcurrent: overrides.maxConcurrent,
    retention: () => ({
      archiveAfterDays: 14,
      deleteAfterDays: 90,
      maxSessions: 100,
      keep: [MAIN_SESSION_KEY, "agent:main:subagent-worker"],
    }),
    subagentTask: createSubagentTask({
      defaultBudgetTokens: null,
      defaultUsdBudget: null,
      readAssistantText: async () => "",
    }),
  });
}

function makeSeedRecord(
  key: string,
  conversationId: ConversationId,
  over: Partial<SessionRecord> = {},
): SessionRecord {
  const now = Date.now();
  return {
    key,
    conversationId,
    parentKey: MAIN_SESSION_KEY,
    kind: "task",
    state: "done",
    title: key,
    task: "seeded task",
    persona: "phoenix",
    model: null,
    createdAt: now,
    updatedAt: now,
    lastSummary: null,
    lastError: null,
    phase: null,
    lastCompactedAt: null,
    taskId: null,
    budgetTokens: null,
    usdBudget: null,
    maxTurns: null,
    usedTokens: 0,
    costUsd: 0,
    costKnown: true,
    turns: 0,
    lastActivityAt: now,
    inFlightTools: 0,
    ...over,
  };
}

describe("Concurrency guards (#244)", () => {
  it("enforces maxConcurrent inside spawnWarmImpl's commit while preserving the busy check", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-warm-cap-"));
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
        const manager = makeSessionManager(runtime, config, { maxConcurrent: 2 });
        const warm = await manager.ensureWarmWorker();
        assert.equal(warm.state, "idle");

        // Fill the concurrency cap with two active parallel subagent rows.
        await runtime.harness.commit(async (tx) => {
          const doc = await tx.doc(SessionsDoc);
          doc.sessions["agent:main:subagent-a"] = makeSeedRecord(
            "agent:main:subagent-a",
            warm.conversationId,
            { state: "running", phase: "awaiting-run" },
          );
          doc.sessions["agent:main:subagent-b"] = makeSeedRecord(
            "agent:main:subagent-b",
            warm.conversationId,
            { state: "waiting", phase: "awaiting-run" },
          );
        }, BACKGROUND_CONTEXT);

        await assert.rejects(
          manager.spawnWarm({ task: "Should hit concurrency cap" }),
          /Concurrency cap reached \(2\/2 subagents active\)/,
        );
        const warmAfterRefusal = await manager.get(warm.key);
        assert.equal(warmAfterRefusal?.state, "idle");
        assert.equal(warmAfterRefusal?.taskId, null);

        // Once one active session finishes, spawnWarm succeeds.
        await runtime.harness.commit(async (tx) => {
          const doc = await tx.doc(SessionsDoc);
          const row = doc.sessions["agent:main:subagent-b"];
          assert.ok(row);
          row.state = "done";
          row.phase = null;
        }, BACKGROUND_CONTEXT);

        const admitted = await manager.spawnWarm({ task: "Now within cap" });
        assert.equal(admitted.state, "running");

        // When the warm worker itself is active (even with maxConcurrent: 1), busy wins over cap.
        const singleCapManager = makeSessionManager(runtime, config, { maxConcurrent: 1 });
        await assert.rejects(
          singleCapManager.spawnWarm({ task: "Busy warm worker" }),
          /The warm worker is busy/,
        );
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies retention to current rows and removes reports only for deleted sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-prune-race-"));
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
        const manager = makeSessionManager(runtime, config);
        const main = await manager.get(MAIN_SESSION_KEY);
        assert.ok(main);
        const now = Date.now();
        const archiveRaceKey = "agent:main:subagent-archive-race";
        const settledKey = "agent:main:subagent-settled";
        const archiveSafeKey = "agent:main:subagent-archive-safe";
        const deleteRaceKey = "agent:main:subagent-delete-race";
        const deleteSafeKey = "agent:main:subagent-delete-safe";
        const deleteGoneKey = "agent:main:subagent-delete-gone";

        await runtime.harness.commit(async (tx) => {
          const doc = await tx.doc(SessionsDoc);
          doc.sessions[archiveRaceKey] = makeSeedRecord(archiveRaceKey, main.conversationId, {
            state: "done",
            updatedAt: now - 20 * DAY_MS,
          });
          doc.sessions[settledKey] = makeSeedRecord(settledKey, main.conversationId, {
            state: "done",
            updatedAt: now - 20 * DAY_MS,
          });
          doc.sessions[archiveSafeKey] = makeSeedRecord(archiveSafeKey, main.conversationId, {
            state: "done",
            updatedAt: now - 20 * DAY_MS,
          });
          doc.sessions[deleteRaceKey] = makeSeedRecord(deleteRaceKey, main.conversationId, {
            state: "archived",
            updatedAt: now - 100 * DAY_MS,
          });
          doc.sessions[deleteSafeKey] = makeSeedRecord(deleteSafeKey, main.conversationId, {
            state: "archived",
            updatedAt: now - 100 * DAY_MS,
          });
          doc.sessions[deleteGoneKey] = makeSeedRecord(deleteGoneKey, main.conversationId, {
            state: "archived",
            updatedAt: now - 100 * DAY_MS,
          });

          const reports = await tx.doc(SubagentReportsDoc);
          for (const key of [settledKey, deleteRaceKey, deleteSafeKey, deleteGoneKey]) {
            reports.reports[`${key}:1`] = {
              id: `${key}:1`,
              key,
              status: "done",
              summary: "done",
              createdAt: now - 100 * DAY_MS,
              deliveredAt: now - 100 * DAY_MS,
            };
          }
        }, BACKGROUND_CONTEXT);

        const preview = await pruneSessionsImpl(manager, { dryRun: true });
        assert.equal(preview.applied, false);
        assert.deepEqual(preview.plan.archive, [archiveRaceKey, settledKey, archiveSafeKey]);
        assert.deepEqual(preview.plan.delete, [deleteRaceKey, deleteSafeKey, deleteGoneKey]);
        assert.equal((await manager.get(settledKey))?.state, "done");
        assert.equal((await manager.get(deleteSafeKey))?.state, "archived");

        const result = await pruneSessionsImpl(
          manager,
          {},
          {
            beforeCommit: async () => {
              await runtime.harness.commit(async (tx) => {
                const doc = await tx.doc(SessionsDoc);
                const resumed = doc.sessions[archiveRaceKey];
                assert.ok(resumed);
                resumed.state = "running";
                resumed.phase = "awaiting-run";

                const settling = doc.sessions[settledKey];
                assert.ok(settling);
                settling.state = "running";
                settling.phase = "awaiting-run";

                const activeDelete = doc.sessions[deleteRaceKey];
                assert.ok(activeDelete);
                activeDelete.state = "waiting";

                delete doc.sessions[deleteGoneKey];
              }, BACKGROUND_CONTEXT);
              await runtime.harness.commit(async (tx) => {
                const doc = await tx.doc(SessionsDoc);
                const settled = doc.sessions[settledKey];
                assert.ok(settled);
                settled.state = "failed";
                settled.phase = null;
                settled.updatedAt = Date.now();
              }, BACKGROUND_CONTEXT);
            },
          },
        );
        assert.equal(result.applied, true);

        const sessionsAfter = await manager.readAll();
        assert.equal(sessionsAfter[settledKey]?.state, "failed");
        assert.deepEqual(result.plan.archive, [archiveSafeKey]);
        assert.deepEqual(result.plan.delete, [deleteSafeKey]);
        assert.ok(result.plan.protected.includes(archiveRaceKey));
        assert.ok(result.plan.protected.includes(deleteRaceKey));
        assert.equal(
          sessionsAfter[archiveRaceKey]?.state,
          "running",
          "concurrently resumed session must not be archived",
        );
        assert.equal(sessionsAfter[archiveSafeKey]?.state, "archived");
        assert.equal(
          sessionsAfter[deleteRaceKey]?.state,
          "waiting",
          "concurrently active session must not be deleted",
        );
        assert.equal(sessionsAfter[deleteSafeKey], undefined);

        const reportsAfter = await runtime.harness.snapshot(SubagentReportsDoc, BACKGROUND_CONTEXT);
        assert.ok(
          reportsAfter?.reports[`${deleteRaceKey}:1`] !== undefined,
          "report for un-deleted session must stay",
        );
        assert.ok(reportsAfter?.reports[`${settledKey}:1`]);
        assert.equal(
          reportsAfter?.reports[`${deleteSafeKey}:1`],
          undefined,
          "report for actually deleted session must be removed",
        );
        assert.ok(
          reportsAfter?.reports[`${deleteGoneKey}:1`] !== undefined,
          "report for session already missing before commit must not be deleted",
        );
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serialises overlapping PluginManager.reload() calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-plugin-serial-"));
    const counterKey = `__plugin_serial_loads_${String(process.pid)}`;
    const holder = globalThis as unknown as Record<string, number | undefined>;
    holder[counterKey] = 0;

    try {
      const pluginsDir = join(dir, "plugins");
      mkdirSync(pluginsDir, { recursive: true });
      const entry = join(pluginsDir, "async-probe.ts");
      writeFileSync(
        entry,
        `const key = ${JSON.stringify(counterKey)};
export async function createPlugin() {
  globalThis[key] = (globalThis[key] ?? 0) + 1;
  await new Promise((resolve) => setTimeout(resolve, 40));
  return { name: "async-probe" };
}
`,
      );

      const installed: Extension[] = [];
      const registry = {
        install: (extension: Extension) => installed.push(extension),
        uninstall: () => undefined,
      } as unknown as Registry;
      const configStore = {
        get: () => ({ plugins: { dir: pluginsDir, disabled: [] } }),
      } as unknown as ConstructorParameters<typeof PluginManager>[0]["configStore"];

      const manager = new PluginManager({
        registry,
        configStore,
        defaultPluginsDir: pluginsDir,
      });

      const [first, second] = await Promise.all([manager.reload(), manager.reload()]);
      assert.equal(holder[counterKey], 1, "overlapping reloads must load the plugin once");
      assert.equal(installed.length, 1, "overlapping reloads must install the plugin once");
      assert.deepEqual(first.loaded, ["async-probe"]);
      assert.deepEqual(second.loaded, ["async-probe"]);
      assert.deepEqual(first.errors, []);
      assert.deepEqual(second.errors, []);

      // A reload queued behind an in-flight load observes edits made mid-flight without stale errors overwriting it.
      const gateKey = `__plugin_serial_gate_${String(process.pid)}`;
      const gateHolder = globalThis as unknown as Record<
        string,
        { started: () => void; release: Promise<void> } | undefined
      >;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let releaseLoad!: () => void;
      const release = new Promise<void>((resolve) => {
        releaseLoad = resolve;
      });
      gateHolder[gateKey] = { started: markStarted, release };
      try {
        writeFileSync(
          entry,
          `const gateKey = ${JSON.stringify(gateKey)};
export async function createPlugin() {
  const gate = globalThis[gateKey];
  gate.started();
  await gate.release;
  return { name: "async-probe-v2" };
}
`,
        );
        const inFlight = manager.reload();
        await started;
        writeFileSync(entry, `export default {};\n`);
        const queued = manager.reload();
        releaseLoad();

        const [inFlightResult, queuedResult] = await Promise.all([inFlight, queued]);
        assert.deepEqual(inFlightResult.errors, []);
        assert.equal(queuedResult.errors.length, 1);
        assert.match(queuedResult.errors[0] ?? "", /did not export a valid Pi Durable Extension/);
        assert.deepEqual(manager.status().errors, queuedResult.errors);
      } finally {
        delete gateHolder[gateKey];
      }
    } finally {
      delete holder[counterKey];
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
