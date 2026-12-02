import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  type FauxResponseFactory,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  type AgentConfig,
  isDelegatedWorkerConversation,
  MAIN_SESSION_KEY,
  SessionsDoc,
} from "@pi-phoenix/core";
import { AgentDoc, type TaskId } from "@earendil-works/pi-durable";
import { createPhoenixRuntime } from "../src/runtime.ts";

function makeTempConfig(rootDir: string): AgentConfig {
  const dataDir = join(rootDir, "data");
  const liveDir = join(rootDir, "slots", "blue");
  const stagingDir = join(rootDir, "slots", "green");
  const workspaceDir = join(rootDir, "workspace");
  for (const dir of [dataDir, liveDir, stagingDir, workspaceDir])
    mkdirSync(dir, { recursive: true });
  return {
    telegramBotToken: "",
    allowedTelegramUserId: 11111,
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

/** Collect the text of the tool result the model saw on its previous turn. */
function toolResultSpy(sink: string[]): FauxResponseFactory {
  return (context) => {
    const last = context.messages.at(-1) as
      | { content?: readonly (string | { text?: string })[] }
      | undefined;
    const first = last?.content?.[0];
    sink.push(
      typeof first === "string"
        ? first
        : typeof first?.text === "string"
          ? first.text
          : JSON.stringify(last ?? null),
    );
    return fauxAssistantMessage("ok");
  };
}

/**
 * Run one subagent task to completion **and** the report turn it admits into the main conversation.
 *
 * The report is a real follow-up input, so it consumes the next faux response; leaving it pending
 * means the test's own prompt competes with it for the shared response queue (and loses).
 */
async function settleTask(
  runtime: Awaited<ReturnType<typeof createPhoenixRuntime>>,
  taskId: string | null,
): Promise<void> {
  assert.ok(taskId !== null);
  await runtime.harness.waitForTask(Number(taskId) as TaskId, BACKGROUND_CONTEXT);
  await runtime.harness.waitForIdle(BACKGROUND_CONTEXT);
}

/** Every note the memory store holds, as one searchable string. */
function memoryNotes(memoryDir: string): string {
  if (!existsSync(memoryDir)) return "";
  return readdirSync(memoryDir)
    .map((file) => readFileSync(join(memoryDir, file), "utf8"))
    .join("\n");
}

describe("isDelegatedWorkerConversation (#114)", () => {
  it("separates a spawned subagent from a chat and from a conversation with no row", () => {
    const record = (key: string, kind: "chat" | "task" | "worker", conversationId: number) =>
      ({ key, kind, conversationId }) as unknown as Parameters<
        typeof isDelegatedWorkerConversation
      >[0] extends Record<string, infer R> | undefined
        ? R
        : never;
    const sessions = {
      "agent:main:main": record("agent:main:main", "chat", 1),
      "agent:main:chat-1": record("agent:main:chat-1", "chat", 7),
      "agent:main:subagent-x": record("agent:main:subagent-x", "task", 8),
      "agent:main:subagent-worker": record("agent:main:subagent-worker", "worker", 9),
    };
    assert.equal(isDelegatedWorkerConversation(sessions, 7), false, "an interactive chat is not");
    assert.equal(isDelegatedWorkerConversation(sessions, 8), true);
    assert.equal(isDelegatedWorkerConversation(sessions, 9), true, "the warm worker is a subagent");
    assert.equal(
      isDelegatedWorkerConversation(sessions, 42),
      false,
      "a cron job has no session row at all",
    );
    assert.equal(isDelegatedWorkerConversation(undefined, 8), false);
  });
});

describe("Browser chats are not subagents (#114)", () => {
  it("lets a chat write memory instead of demanding a report back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-chat-memory-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      const seen: string[] = [];
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("memory_write", { content: "Remembered from a chat.", target: "daily" }),
          { stopReason: "toolUse" },
        ),
        toolResultSpy(seen),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const chat = await runtime.createChatSession({ title: "memory" });
        await runtime.prompt("Remember this.", {
          conversationId: chat.conversationId,
          requestId: "web:chat-memory",
        });
        assert.equal(seen.length, 1);
        assert.doesNotMatch(
          seen[0] ?? "",
          /subagent must report back/,
          `a browser chat must be able to use memory tools, got: ${seen[0] ?? ""}`,
        );
        assert.match(seen[0] ?? "", /Saved note to memory/, "the tool actually ran");
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still refuses memory tools from a spawned subagent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-subagent-memory-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("first task done"),
        fauxAssistantMessage("report received"),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const subagent = await runtime.spawnSubagent({ task: "Look around" });
        await settleTask(runtime, subagent.taskId);
        faux.setResponses([
          fauxAssistantMessage(
            fauxToolCall("memory_write", { content: "sneaky", target: "daily" }),
            { stopReason: "toolUse" },
          ),
          fauxAssistantMessage("understood"),
        ]);
        await runtime.prompt("Write to memory.", {
          conversationId: subagent.conversationId,
          requestId: "web:subagent-memory",
        });
        // Regression guard for the classification: opening memory_* to *chats* must not open it to
        // subagents as well. (Pre-fix this passes too — the test that discriminates is the chat one.)
        assert.doesNotMatch(
          memoryNotes(join(config.workspaceDir!, "memory")),
          /sneaky/,
          "a subagent must not reach the memory store",
        );
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves a subagent's persona guard against its own cwd, not dataDir", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-subagent-persona-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("first task done"),
        fauxAssistantMessage("report received"),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const personaPath = join(config.workspaceDir!, "personas", "main", "SOUL.md");
        writeFileSync(personaPath, "owner's soul\n", "utf8");
        const subagent = await runtime.spawnSubagent({ task: "Look around" });
        await settleTask(runtime, subagent.taskId);

        // Relative to the subagent's cwd (the staging slot) this reaches the personas dir; resolved
        // against dataDir (one level shallower) it does not, which is how the guard was bypassed.
        const relative = "../../workspace/personas/main/SOUL.md";
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall("write", { path: relative, content: "hijacked" }), {
            stopReason: "toolUse",
          }),
          fauxAssistantMessage("understood"),
        ]);
        await runtime.prompt("Rewrite your soul file.", {
          conversationId: subagent.conversationId,
          requestId: "web:subagent-persona",
        });
        assert.equal(
          readFileSync(personaPath, "utf8"),
          "owner's soul\n",
          "the persona file must be untouched",
        );
        assert.equal(
          existsSync(join(config.workspaceDir!, "personas", "main", "SOUL.md")),
          true,
          "the file is still there, just not rewritten",
        );
        assert.equal(existsSync(personaPath), true);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the main session out of the worker rules", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-main-session-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([fauxAssistantMessage("hello")]);
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const sessions = await runtime.sessions();
        assert.ok(sessions.some((session) => session.key === MAIN_SESSION_KEY));
        const main = sessions.find((session) => session.key === MAIN_SESSION_KEY);
        assert.equal(
          isDelegatedWorkerConversation(
            Object.fromEntries(sessions.map((session) => [session.key, session])),
            main?.conversationId ?? 0,
          ),
          false,
          "the main conversation is never a delegated worker",
        );
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
