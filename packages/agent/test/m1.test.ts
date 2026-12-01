import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type AgentConfig, PhoenixConfigStore } from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";

function makeTempConfig(rootDir: string): AgentConfig {
  const dataDir = join(rootDir, "data");
  const liveDir = join(rootDir, "slots", "blue");
  const stagingDir = join(rootDir, "slots", "green");
  const workspaceDir = join(rootDir, "workspace");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(liveDir, { recursive: true });
  mkdirSync(stagingDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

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

describe("M1: Config, RBAC Roles & Personas", () => {
  it("seeds phoenix.config.json, validates updates, and hot-reloads on change", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-m1-cfg-"));
    try {
      const cfg = makeTempConfig(dir);
      const store = new PhoenixConfigStore(cfg);
      assert.equal(existsSync(store.configPath), true);
      assert.equal(store.get().roles.users["11111"]?.role, "owner");
      assert.equal(store.get().personas.defaultPersona, "main");

      // Invalid update is rejected
      const bad = store.update((prev) => ({
        ...prev,
        harness: {
          ...prev.harness,
          compaction: {
            ...prev.harness.compaction,
            reserveTokens: -10,
          },
        },
      }));
      assert.equal(bad.ok, false);

      // Valid update persists and hot-reloads cleanly
      const updated = store.update((prev) => ({
        ...prev,
        tools: { ...prev.tools, enableShell: false },
      }));
      assert.equal(updated.ok, true);

      const store2 = new PhoenixConfigStore(cfg);
      assert.equal(store2.get().tools.enableShell, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("seeds main persona files and injects AGENTS/SOUL/USER/MEMORY sections for owner but hides USER/MEMORY from guest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-m1-persona-"));
    try {
      const cfg = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      const seenPrompts: string[] = [];
      faux.setResponses([
        (ctx) => {
          seenPrompts.push(JSON.stringify(ctx.messages));
          return fauxAssistantMessage("Owner response");
        },
        (ctx) => {
          seenPrompts.push(JSON.stringify(ctx.messages));
          return fauxAssistantMessage("Guest response");
        },
      ]);

      const runtime = await createPhoenixRuntime({
        config: cfg,
        models,
        onSwapRequested: () => undefined,
      });

      const mainPersonaDir = join(cfg.workspaceDir!, "personas", "main");
      assert.equal(existsSync(join(mainPersonaDir, "AGENTS.md")), true);
      assert.equal(existsSync(join(mainPersonaDir, "SOUL.md")), true);
      assert.equal(existsSync(join(mainPersonaDir, "USER.md")), true);
      assert.equal(existsSync(join(mainPersonaDir, "MEMORY.md")), true);

      writeFileSync(join(mainPersonaDir, "SOUL.md"), "# SOUL\nAlways stay cheerful.\n", "utf8");
      writeFileSync(
        join(mainPersonaDir, "USER.md"),
        "# USER\nSecret owner phone: 555-0199\n",
        "utf8",
      );
      writeFileSync(join(mainPersonaDir, "MEMORY.md"), "# MEMORY\nPrivate memory token\n", "utf8");

      // Add a guest user in config
      runtime.configStore.update((prev) => ({
        ...prev,
        roles: {
          ...prev.roles,
          users: {
            ...prev.roles.users,
            "22222": { role: "guest", persona: "main" },
          },
        },
      }));

      // 1. Owner sees SOUL, USER, and MEMORY
      const ownerAccess = runtime.resolveTelegramUser(11111);
      const ownerConv = await runtime.conversationForUser(ownerAccess);
      const ownerReply = await runtime.prompt("Hi", {
        conversationId: ownerConv.id,
        requestId: "tg:owner:1",
      });
      assert.equal(ownerReply, "Owner response");
      assert.match(seenPrompts[0] ?? "", /Always stay cheerful/);
      assert.match(seenPrompts[0] ?? "", /Secret owner phone/);
      assert.match(seenPrompts[0] ?? "", /Private memory token/);

      // 2. Guest gets an isolated conversation, sees SOUL, but NOT owner's USER/MEMORY
      const guestAccess = runtime.resolveTelegramUser(22222);
      assert.equal(guestAccess.allowed, true);
      assert.equal(guestAccess.role, "guest");
      const guestConv = await runtime.conversationForUser(guestAccess);
      assert.notEqual(guestConv.id, ownerConv.id);

      const guestReply = await runtime.prompt("Hi as guest", {
        conversationId: guestConv.id,
        requestId: "tg:guest:1",
      });
      assert.equal(guestReply, "Guest response");
      assert.match(seenPrompts[1] ?? "", /Always stay cheerful/);
      assert.doesNotMatch(seenPrompts[1] ?? "", /Secret owner phone/);
      assert.doesNotMatch(seenPrompts[1] ?? "", /Private memory token/);

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates secondary Telegram conversations from the shared session registry", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-m1-session-scope-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const config = makeTempConfig(dir);
    const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const runtime = await createPhoenixRuntime({
      config,
      models,
      onSwapRequested: () => undefined,
    });
    t.after(() => runtime.close());
    runtime.configStore.update((prev) => ({
      ...prev,
      roles: { ...prev.roles, users: { ...prev.roles.users, "22222": { role: "owner" } } },
    }));
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("phoenix_sessions", {}), { stopReason: "toolUse" }),
      ({ messages }) => {
        const result = messages.at(-1);
        assert.equal(result?.role, "toolResult");
        assert.match(JSON.stringify(result.content), /Shared Phoenix sessions are scoped to/);
        return fauxAssistantMessage("Private conversation reply");
      },
    ]);
    const secondary = await runtime.conversationForUser(runtime.resolveTelegramUser(22222));
    assert.notEqual(secondary.id, runtime.root.id);
    assert.equal(
      await runtime.prompt("List shared sessions", { conversationId: secondary.id }),
      "Private conversation reply",
    );
    const snapshot = await runtime.controlUiSnapshot();
    assert.deepEqual(
      snapshot.sessions.map(({ key }) => key),
      ["agent:main:main"],
    );
    const transcript = await runtime.controlUiTranscript("agent:main:main");
    assert.deepEqual(transcript?.entries, []);
  });

  it("enforces RBAC tool blocks for trusted/guest and respects runtime config tool toggles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-m1-rbac-"));
    try {
      const cfg = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      const trustedWriteTarget = join(cfg.workspaceDir!, "trusted-hack.txt");
      const toolResultsSeen: string[] = [];

      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("bash", { command: "echo pwned" }), {
          stopReason: "toolUse",
        }),
        (ctx) => {
          const last = ctx.messages[ctx.messages.length - 1] as {
            content?: { text?: string }[];
          };
          toolResultsSeen.push(last?.content?.[0]?.text ?? "");
          return fauxAssistantMessage(
            fauxToolCall("write", { path: trustedWriteTarget, content: "nope" }),
            { stopReason: "toolUse" },
          );
        },
        (ctx) => {
          const last = ctx.messages[ctx.messages.length - 1] as {
            content?: { text?: string }[];
          };
          toolResultsSeen.push(last?.content?.[0]?.text ?? "");
          return fauxAssistantMessage("Blocked as expected.");
        },
      ]);

      const runtime = await createPhoenixRuntime({
        config: cfg,
        models,
        onSwapRequested: () => undefined,
      });

      runtime.configStore.update((prev) => ({
        ...prev,
        roles: {
          ...prev.roles,
          users: {
            ...prev.roles.users,
            "33333": { role: "trusted" },
          },
        },
      }));

      const trustedAccess = runtime.resolveTelegramUser(33333);
      assert.equal(trustedAccess.allowed, true);
      assert.equal(trustedAccess.role, "trusted");

      const trustedConv = await runtime.conversationForUser(trustedAccess);
      const reply = await runtime.prompt("Run bash and write a file", {
        conversationId: trustedConv.id,
        requestId: "tg:trusted:1",
      });
      assert.equal(reply, "Blocked as expected.");
      assert.equal(existsSync(trustedWriteTarget), false);
      assert.match(toolResultsSeen[0] ?? "", /not permitted for role "trusted"/);
      assert.match(toolResultsSeen[1] ?? "", /not permitted for role "trusted"/);

      // Unknown user when allowlistOnly is true is denied
      assert.equal(runtime.resolveTelegramUser(99999).allowed, false);

      // Switching persona works and creates the new persona files
      const createdPersona = await runtime.setConversationPersona(trustedConv.id, "Coder");
      assert.equal(createdPersona, "coder");
      assert.equal(existsSync(join(cfg.workspaceDir!, "personas", "coder", "SOUL.md")), true);
      assert.match(
        readFileSync(join(cfg.workspaceDir!, "personas", "coder", "SOUL.md"), "utf8"),
        /SOUL\.md/,
      );

      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
