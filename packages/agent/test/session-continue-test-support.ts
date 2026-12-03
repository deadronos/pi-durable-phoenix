/** Shared fixtures and helpers for session pause and continue/resume tests. */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { JsonObject, TaskId } from "@earendil-works/pi-durable";
import { type AgentConfig, MAIN_SESSION_KEY, type SessionRecord } from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";
import { SessionsDoc, SubagentReportsDoc } from "../src/sessions/state.ts";

/**
 * #141: a subagent that stops at its tool-round cap is *paused*, not broken.
 *
 * The cap is the conversation's `maxTurns`, which counts tool rounds — so `maxTurns: 1` plus a
 * tool-calling first response reaches it deterministically. These tests drive the real runtime with
 * a fake provider, like the existing session tests, because the bug lived in the settle path and a
 * unit test of a pure helper would have passed while the row still said `failed`.
 */
export function makeTempConfig(rootDir: string): AgentConfig {
  const dataDir = join(rootDir, "data");
  const liveDir = join(rootDir, "slots", "blue");
  const stagingDir = join(rootDir, "slots", "green");
  const workspaceDir = join(rootDir, "workspace");
  for (const dir of [dataDir, liveDir, stagingDir, workspaceDir])
    mkdirSync(dir, { recursive: true });
  return {
    telegramBotToken: "",
    allowedTelegramUserId: 12345,
    provider: "faux",
    modelId: "faux-1",
    dataDir,
    liveDir,
    stagingDir,
    workspaceDir,
    slot: "blue",
    generation: 1,
    heartbeatIntervalMs: 500,
    headless: true,
  };
}

export type Runtime = Awaited<ReturnType<typeof createPhoenixRuntime>>;

export function makeModels() {
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

/** One tool round: the model calls a registered no-op tool, so the run needs a second model call. */
export function toolRound(tool = "current_time", args: JsonObject = {}) {
  return fauxAssistantMessage(fauxToolCall(tool, args), { stopReason: "toolUse" });
}

export async function settleTask(runtime: Runtime, taskId: string | null): Promise<void> {
  assert.ok(taskId !== null);
  await runtime.harness.waitForTask(Number(taskId) as TaskId, BACKGROUND_CONTEXT);
  await runtime.harness.waitForIdle(BACKGROUND_CONTEXT);
}

export async function recordOf(runtime: Runtime, key: string): Promise<SessionRecord | undefined> {
  return (await runtime.sessions()).find((row) => row.key === key);
}

export async function waitForRecord(
  runtime: Runtime,
  key: string,
  done: (record: SessionRecord) => boolean,
  timeoutMs = 8_000,
): Promise<SessionRecord> {
  const deadline = Date.now() + timeoutMs;
  let record = await recordOf(runtime, key);
  while (Date.now() < deadline) {
    if (record !== undefined && done(record)) return record;
    await new Promise((resolve) => setTimeout(resolve, 25));
    record = await recordOf(runtime, key);
  }
  assert.ok(record !== undefined, `session ${key} disappeared`);
  assert.fail(
    `session ${key} never reached the expected state; last was ${record.state} ` +
      `(continuable=${String(record.continuable)}, lastError=${record.lastError ?? "none"})`,
  );
}

export function reportFor(runtime: Runtime, key: string) {
  return runtime.harness
    .snapshot(SubagentReportsDoc, BACKGROUND_CONTEXT)
    .then((doc) => Object.values(doc?.reports ?? {}).find((report) => report.key === key));
}

/** A paused row: `failed` + `continuable`, idle for hours, with no task that can settle it. */
export async function seedPaused(
  runtime: Runtime,
  key: string,
  over: Partial<SessionRecord> = {},
): Promise<SessionRecord> {
  const holder = await runtime.createChatSession({ title: "seed holder" });
  await runtime.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const template = doc.sessions[MAIN_SESSION_KEY];
    assert.ok(template);
    delete doc.sessions[holder.key];
    doc.sessions[key] = {
      ...template,
      key,
      kind: "task",
      conversationId: holder.conversationId,
      state: "failed",
      phase: null,
      taskId: null,
      continuable: true,
      turns: 3,
      lastSummary: "Stopped at 4 turns — resumable: subagent_continue " + key,
      lastError: null,
      lastActivityAt: Date.now() - 3 * 60 * 60 * 1000,
      updatedAt: Date.now() - 3 * 60 * 60 * 1000,
      ...over,
    };
  }, BACKGROUND_CONTEXT);
  const record = await recordOf(runtime, key);
  assert.ok(record !== undefined);
  return record;
}
