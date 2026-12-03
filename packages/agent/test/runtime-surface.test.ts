import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { AgentConfig } from "@pi-phoenix/core";
import * as runtimeModule from "../src/runtime.ts";
import {
  createPhoenixRuntime,
  formatLiveStatus,
  normalizeShowThinking,
  type PhoenixRuntime,
} from "../src/runtime.ts";
import { buildConversationAgentChange } from "../src/runtime/agent-change.ts";
import { formatToolOutputTail } from "../src/runtime/status.ts";
import { summarizeUsage } from "../src/runtime/usage.ts";

/**
 * `runtime.ts` was split into `runtime/*.ts` (#122 criterion 3). This fixture was captured from the
 * *unmodified* 1,895-line file before the first edit, and pins:
 *
 * - the module's exported names (a missing re-export breaks `index.ts`, `control-ui/adapter.ts`
 *   and every test),
 * - every member of the object `createPhoenixRuntime` returns, with its arity — the factory is the
 *   only place those members are created, so a delegator that quietly loses a parameter fails here
 *   instead of at the call site,
 * - the model-visible tool surface in registration order, and
 * - `formatLiveStatus` / `normalizeShowThinking` output for fixed inputs.
 *
 * The interface itself is pinned at the type level below: `keyof PhoenixRuntime` must stay exactly
 * this union, so a member added to the interface without an implementation (or vice versa) fails
 * `pnpm check`.
 */
const fixture = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "fixtures", "runtime-surface.json"),
    "utf8",
  ),
) as {
  moduleExports: string[];
  moduleFunctions: string[];
  runtimeObject: { name: string; kind: string; arity: number | null }[];
  sessionTools: { name: string; kind: string; arity: number | null }[];
  toolExposure: {
    offered: string[];
    deferred: string[];
    removed: string[];
    codemode: boolean;
    names: string[];
  };
  usageSnapshotKeys: string[];
  usageTotalsKeys: string[];
  usageTotals: Record<string, number>;
  usageActiveTasks: number;
  liveStatus: { label: string; output: string | null }[];
  thinkingValues: { input: string | null; output: string }[];
  tailCases: { label: string; output: string[] }[];
  usageCases: {
    label: string;
    totals: Record<string, number>;
    models: unknown;
    tools: unknown;
    activeTasks: number;
    updatedAtIsIso: boolean;
  }[];
  agentChangeCases: { label: string; output: unknown }[];
};

type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const interfaceKeys: Exact<
  keyof PhoenixRuntime,
  | "abort"
  | "approvalManager"
  | "approveSkillDraft"
  | "backupStatus"
  | "breakLease"
  | "close"
  | "closeSession"
  | "compact"
  | "compactionStatus"
  | "config"
  | "configHealth"
  | "configStore"
  | "continueSession"
  | "controlUiCapabilities"
  | "controlUiObserve"
  | "controlUiSessionConversationId"
  | "controlUiSnapshot"
  | "controlUiTranscript"
  | "conversationForUser"
  | "createBackup"
  | "createChatSession"
  | "cronManager"
  | "decisionModelStatus"
  | "deployReport"
  | "enqueueControlUiPrompt"
  | "getConversationPersona"
  | "getUsage"
  | "handlePostBootNotices"
  | "harness"
  | "hotZoneStatus"
  | "invokeSkill"
  | "leaseStatus"
  | "listBackups"
  | "listPendingApprovals"
  | "listPlugins"
  | "listSkillDrafts"
  | "listSkills"
  | "loopGuardStats"
  | "mcpManager"
  | "mcpStatus"
  | "memoryManager"
  | "noteSessionActivity"
  | "openCodeAuthSummary"
  | "personaManager"
  | "pluginManager"
  | "prompt"
  | "pruneSessions"
  | "readSessionInbox"
  | "reclaimSession"
  | "rejectSkillDraft"
  | "reloadHotZone"
  | "reloadMcp"
  | "reloadPlugins"
  | "requestRebuild"
  | "reset"
  | "resolveApproval"
  | "resolveTelegramUser"
  | "root"
  | "searchSkills"
  | "sendSessionMessage"
  | "sessionTools"
  | "sessions"
  | "setApprovalHandler"
  | "setConversationPersona"
  | "setOwnerNotifier"
  | "showSkill"
  | "showSkillDraft"
  | "skillManager"
  | "spawnSubagent"
  | "spawnWarmSubagent"
  | "startHeartbeat"
  | "steerSession"
  | "stopHeartbeat"
  | "supervisorConfig"
  | "supervisorTick"
  | "sweepOrphanedSessions"
  | "thinking"
  | "toolExposure"
  | "toolUsage"
> = true;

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

function describeObject(value: object): { name: string; kind: string; arity: number | null }[] {
  return Object.getOwnPropertyNames(value)
    .toSorted()
    .map((name) => {
      const entry = (Object.getOwnPropertyDescriptor(value, name) as { value?: unknown }).value;
      const kind =
        typeof entry === "function"
          ? "function"
          : entry === null
            ? "null"
            : Array.isArray(entry)
              ? "array"
              : typeof entry;
      return {
        name,
        kind,
        arity: typeof entry === "function" ? (entry as (...args: never[]) => unknown).length : null,
      };
    });
}

describe("runtime.ts surface (#122)", () => {
  it("keeps the module's exports", () => {
    assert.deepEqual(Object.keys(runtimeModule).toSorted(), fixture.moduleExports);
    const functions = Object.entries(runtimeModule)
      .filter(([, value]) => typeof value === "function")
      .map(([name]) => name)
      .toSorted();
    assert.deepEqual(functions, fixture.moduleFunctions);
  });

  it("keeps every runtime member and its arity", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-runtime-surface-"));
    const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const runtime = await createPhoenixRuntime({
      config: makeTempConfig(dir),
      models,
      storage: new MemoryStorage(),
      onSwapRequested: () => undefined,
    });
    try {
      assert.deepEqual(describeObject(runtime), fixture.runtimeObject);
      assert.deepEqual(describeObject(runtime.sessionTools), fixture.sessionTools);

      const exposure = runtime.toolExposure();
      assert.deepEqual(
        {
          offered: exposure.offered,
          deferred: exposure.deferred,
          removed: exposure.removed,
          codemode: exposure.codemode,
          names: exposure.names,
        },
        fixture.toolExposure,
      );

      const usage = await runtime.getUsage();
      assert.deepEqual(Object.keys(usage).toSorted(), fixture.usageSnapshotKeys);
      assert.deepEqual(Object.keys(usage.totals).toSorted(), fixture.usageTotalsKeys);
      assert.deepEqual(usage.totals, fixture.usageTotals);
      assert.equal(usage.activeTasks, fixture.usageActiveTasks);
    } finally {
      await runtime.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the interface's member union", () => {
    // The constant is a compile-time assertion; naming it keeps the linter honest.
    assert.equal(interfaceKeys, true);
  });

  it("keeps the live-status and thinking formatting", () => {
    const liveCases = [
      { label: "no run", live: undefined, options: {} },
      { label: "thinking", live: { run: { turns: 0 } }, options: {} },
      { label: "thinking live", live: { run: { turns: 2 } }, options: { showThinking: "live" } },
      { label: "compacting", live: { run: { turns: 1 }, compactions: [{}] }, options: {} },
      {
        label: "approval",
        live: { run: { turns: 0 }, tools: [{ name: "bash", status: "sleeping" }] },
        options: {},
      },
      {
        label: "running with output",
        live: {
          run: { turns: 0 },
          tools: [
            {
              name: "bash",
              status: "running",
              output: Array.from({ length: 12 }, (_, i) => `line ${String(i + 1)}`).join("\n"),
              droppedLines: 2,
            },
          ],
        },
        options: { now: 1_000 },
      },
      {
        label: "retry",
        live: { run: { turns: 0 }, generation: { retry: true, attempt: 3 } },
        options: {},
      },
      {
        label: "thinking with reasoning",
        live: {
          run: { turns: 0 },
          generation: {
            message: {
              content: [
                { type: "thinking", thinking: "why " },
                { type: "text", text: "x" },
              ],
            },
          },
        },
        options: { showThinking: "live" },
      },
    ] as const;
    assert.deepEqual(
      liveCases.map(({ label, live, options }) => ({
        label,
        output: formatLiveStatus(live as never, options as never) ?? null,
      })),
      fixture.liveStatus,
    );

    assert.deepEqual(
      ["off", "live", "final", " LIVE ", "", undefined, "weird"].map((value) => ({
        input: value ?? null,
        output: normalizeShowThinking(value),
      })),
      fixture.thinkingValues,
    );
  });

  it("keeps the helpers that moved out of runtime.ts", () => {
    // `formatToolOutputTail`: the running-output tail shown under a long tool call.
    assert.deepEqual(
      [
        { label: "empty", output: undefined, dropped: undefined },
        { label: "blank", output: "  \n ", dropped: 0 },
        {
          label: "long tail",
          output: Array.from({ length: 12 }, (_, i) => `${String(i + 1)}-${"x".repeat(200)}`).join(
            "\n",
          ),
          dropped: 3,
        },
      ].map(({ label, output, dropped }) => ({
        label,
        output: formatToolOutputTail(output, dropped),
      })),
      fixture.tailCases,
    );

    // `summarizeUsage`: bucket totals, and that `updatedAt` is a real timestamp.
    const usageState = {
      models: {
        m1: {
          input: 1,
          output: 2,
          cacheRead: 3,
          cacheWrite: 4,
          totalTokens: 10,
          cost: { total: 0.5 },
        },
        m2: { input: 5, output: 0, totalTokens: 5 },
      },
      tools: { t1: { totalTokens: 7, cost: { total: 0.25 } } },
    };
    const usageCases = [
      { label: "empty buckets", usage: { models: {}, tools: {} }, activeTasks: 0 },
      { label: "two models one tool", usage: usageState, activeTasks: 2 },
    ].map(({ label, usage, activeTasks }) => {
      const result = summarizeUsage(usage as never, activeTasks);
      return {
        label,
        totals: result.totals,
        models: result.models,
        tools: result.tools,
        activeTasks: result.activeTasks,
        updatedAtIsIso: !Number.isNaN(Date.parse(result.updatedAt)),
      };
    });
    assert.deepEqual(usageCases, fixture.usageCases);

    // `buildConversationAgentChange`: the maxTurns precedence chain (user rule > config > role).
    const behavior = {
      model: { provider: "p", modelId: "m", thinkingLevel: "medium" },
      harness: { maxTurns: 7 },
    };
    assert.deepEqual(
      [
        { label: "owner default", role: "owner", userMaxTurns: undefined },
        { label: "guest default", role: "guest", userMaxTurns: undefined },
        { label: "user override", role: "guest", userMaxTurns: 3 },
        { label: "no harness maxTurns", role: "owner", userMaxTurns: undefined, noMax: true },
        {
          label: "no harness maxTurns guest",
          role: "guest",
          userMaxTurns: undefined,
          noMax: true,
        },
      ].map(({ label, role, userMaxTurns, noMax }) => ({
        label,
        output: buildConversationAgentChange(
          (noMax ? { ...behavior, harness: {} } : behavior) as never,
          "/tmp/cwd",
          role as never,
          userMaxTurns,
        ),
      })),
      fixture.agentChangeCases,
    );
  });
});
