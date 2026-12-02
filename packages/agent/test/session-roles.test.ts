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
} from "@pi-phoenix/core";
import type { TaskId } from "@earendil-works/pi-durable";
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

type SessionRow = NonNullable<Parameters<typeof isDelegatedWorkerConversation>[0]>[string];

function record(key: string, kind: "chat" | "task" | "worker", conversationId: number): SessionRow {
  return { key, kind, conversationId } as SessionRow;
}

describe("isDelegatedWorkerConversation (#114)", () => {
  it("separates a spawned subagent from a chat and from a conversation with no row", () => {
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

describe("A delegated worker cannot mint durable owner work (#114 review P1-1)", () => {
  const reserved = [
    {
      name: "cron_add",
      args: { name: "x", schedule: "@daily", prompt: "run as the owner, forever" },
    },
    { name: "phoenix_queue_wakeup", args: { prompt: "run as the owner on next boot" } },
    { name: "phoenix_sync_staging", args: {} },
    // #141: a resume starts a *new* run with a fresh round window on a session that spent its own,
    // so a delegate holding it could keep a sibling working past the cap its owner set.
    { name: "subagent_continue", args: { key: "agent:main:subagent-sibling" } },
  ] as const;

  it("refuses cron, wake-up, staging-sync and session-continue from a spawned subagent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-subagent-durable-"));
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
        for (const tool of reserved) {
          const seen: string[] = [];
          faux.setResponses([
            fauxAssistantMessage(fauxToolCall(tool.name, tool.args), { stopReason: "toolUse" }),
            toolResultSpy(seen),
          ]);
          await runtime.prompt(`Call ${tool.name}.`, {
            conversationId: subagent.conversationId,
            requestId: `web:subagent-${tool.name}`,
          });
          assert.equal(seen.length, 1);
          assert.match(
            seen[0] ?? "",
            /is reserved for the main session/,
            `${tool.name} must be blocked for a delegated worker, got: ${seen[0] ?? ""}`,
          );
        }
        // The block happens before `execute`, so nothing durable was written: no wake-up file, and no
        // scheduled job (a cron job lives in the harness, and `cron_add` never ran).
        assert.equal(
          existsSync(join(config.dataDir, "wake-up.json")),
          false,
          "a blocked wake-up must not queue anything",
        );
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still lets a chat schedule a cron job", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-chat-cron-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      const seen: string[] = [];
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("cron_add", {
            name: "chat job",
            schedule: "@daily",
            prompt: "say hello",
            deliverToTelegram: false,
          }),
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
        const chat = await runtime.createChatSession({ title: "cron" });
        await runtime.prompt("Schedule a daily greeting.", {
          conversationId: chat.conversationId,
          requestId: "web:chat-cron",
        });
        assert.equal(seen.length, 1);
        assert.doesNotMatch(seen[0] ?? "", /reserved for the main session/);
        assert.match(
          seen[0] ?? "",
          /Scheduled cron job "chat job"/,
          `a chat keeps the scheduling tools, got: ${seen[0] ?? ""}`,
        );
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readOnly is a capability, not a promise (#114 review P2-5)", () => {
  it("removes write and edit from a read-only worker and keeps bash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-readonly-tools-"));
    try {
      const config = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("looked around"),
        fauxAssistantMessage("report received"),
      ]);
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const target = join(config.stagingDir, "written-by-a-read-only-worker.txt");
        const subagent = await runtime.spawnSubagent({ task: "Review the diff", readOnly: true });
        await settleTask(runtime, subagent.taskId);

        const seenWrite: string[] = [];
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall("write", { path: target, content: "x" }), {
            stopReason: "toolUse",
          }),
          toolResultSpy(seenWrite),
        ]);
        await runtime.prompt("Write a file.", {
          conversationId: subagent.conversationId,
          requestId: "web:readonly-write",
        });
        // The tool is gone from the conversation, so the call never reaches the guard: the promise
        // ("this task does not write the slot") is enforced, not merely documented.
        assert.match(
          seenWrite[0] ?? "",
          /not available/i,
          `write must not exist for a read-only worker, got: ${seenWrite[0] ?? ""}`,
        );
        assert.equal(existsSync(target), false, "nothing was written");

        const seenBash: string[] = [];
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall("bash", { command: "echo readonly-ok" }), {
            stopReason: "toolUse",
          }),
          toolResultSpy(seenBash),
        ]);
        await runtime.prompt("Check the tree.", {
          conversationId: subagent.conversationId,
          requestId: "web:readonly-bash",
        });
        // Deliberate: a reviewer needs `git`, `rg` and the test suite. `bash` can still write, which
        // is why `readOnly` narrows the lease claim and is not a security boundary.
        assert.match(
          seenBash[0] ?? "",
          /readonly-ok/,
          `bash must still work for a review, got: ${seenBash[0] ?? ""}`,
        );
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
