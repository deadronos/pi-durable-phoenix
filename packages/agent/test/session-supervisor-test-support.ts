/** Shared fixtures and helpers for session supervisor, boot sweep, and messaging tests. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { type AgentConfig, MAIN_SESSION_KEY, type SessionRecord } from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";
import { SessionsDoc } from "../src/sessions/state.ts";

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

export type Runtime = Awaited<ReturnType<typeof createPhoenixRuntime>>;

export function makeModels() {
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

export async function open(
  config: AgentConfig,
  models: ReturnType<typeof createModels>,
): Promise<Runtime> {
  return createPhoenixRuntime({ config, models, onSwapRequested: () => undefined });
}

/**
 * A conversation of its own, the way a real session has one. Seeding a row with `main`'s
 * `conversationId` would make every seeded row look like it shares main's live run — which is exactly
 * the kind of "live work" the supervisor now looks for (#126 review P1-1).
 */
export async function freshConversation(runtime: Runtime): Promise<ConversationId> {
  const holder = await runtime.createChatSession({ title: "seed holder" });
  // Drop the placeholder row: a conversation belongs to exactly one session, and `noteActivity`
  // resolves a conversation to its row.
  await runtime.harness.commit(async (tx) => {
    delete (await tx.doc(SessionsDoc)).sessions[holder.key];
  }, BACKGROUND_CONTEXT);
  return holder.conversationId;
}

export async function seedRecord(
  runtime: Runtime,
  key: string,
  over: Partial<SessionRecord>,
): Promise<void> {
  const conversationId = await freshConversation(runtime);
  await runtime.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const template = doc.sessions[MAIN_SESSION_KEY];
    assert.ok(template);
    doc.sessions[key] = { ...template, key, kind: "task", conversationId, ...over };
  }, BACKGROUND_CONTEXT);
}

export async function waitFor(check: () => Promise<boolean>, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

/**
 * A hang guard, not a timing assertion: a supervisor pass that never returns is a failure mode of its
 * own (an unbounded wait on an abortable run), and it must fail the test rather than stall the suite.
 */
export async function withDeadline<T>(work: Promise<T>, message: string, ms = 5_000): Promise<T> {
  const deadline = new Promise<never>((_resolve, reject) => {
    setTimeout(() => reject(new Error(message)), ms).unref();
  });
  return Promise.race([work, deadline]);
}

export async function recordOf(runtime: Runtime, key: string): Promise<SessionRecord | undefined> {
  return (await runtime.sessions()).find((row) => row.key === key);
}

/**
 * Crash a real process mid-run and hand the storage to a new one (#126 review P0-1).
 *
 * A pi-durable task is durable: the second process resumes the run the first left unfinished. The
 * sweep therefore may not decide on "no driver attached" — it has to look at the task.
 */
export function crashMidRun(
  dir: string,
  phase = "generation",
): { signal: string | null; status: number | null } {
  const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "crash-mid-run.ts");
  const child = spawnSync(process.execPath, ["--experimental-strip-types", fixture, dir, phase], {
    encoding: "utf8",
    timeout: 30_000,
  });
  return { signal: child.signal, status: child.status };
}

/** A provider request that never answers until the test releases it — a "working" silent run. */
export function hangingRun(): {
  step: (context: { messages: { content: unknown }[] }) => Promise<AssistantMessage>;
  release: () => void;
  entered: Promise<void>;
} {
  const gate = Promise.withResolvers<AssistantMessage>();
  const entered = Promise.withResolvers<void>();
  return {
    step: (context) => {
      if (!mentionsCrashTask(context)) return Promise.resolve(fauxAssistantMessage("ok"));
      entered.resolve();
      return gate.promise;
    },
    release: () => gate.resolve(fauxAssistantMessage("late answer")),
    entered: entered.promise,
  };
}

export function mentionsCrashTask(context: { messages: { content: unknown }[] }): boolean {
  return context.messages.some((message) =>
    JSON.stringify(message.content).includes("CRASH-MID-RUN"),
  );
}
