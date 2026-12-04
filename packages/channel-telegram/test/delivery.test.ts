import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { GrammyError } from "grammy";
import type { AgentConfig } from "@pi-phoenix/core";
import {
  createTelegramBridge,
  enqueueControlUiTelegramMirror,
  enqueueTelegramMessage,
  type PhoenixChannelRuntime,
} from "../src/telegram.ts";
import { TelegramDeliveryQueue } from "../src/delivery.ts";

test("Telegram delivery survives reopen and skips confirmed chunks and duplicate updates", () => {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-telegram-"));
  const file = join(dir, "telegram.sqlite");
  let queue = new TelegramDeliveryQueue(file);
  const input = {
    id: "tg:10:20",
    chatId: 10,
    userId: 7,
    text: "hello",
    whenBusy: "followUp" as const,
  };
  try {
    queue.enqueueInput(input);
    queue.close();
    queue = new TelegramDeliveryQueue(file);
    assert.deepEqual(queue.pending()[0]?.input, input);
    queue.saveReply(input.id, ["first", "second"]);
    queue.confirmChunk(input.id, 0);
    queue.close();
    queue = new TelegramDeliveryQueue(file);
    queue.enqueueInput(input);
    assert.deepEqual(queue.pending()[0]?.chunks, ["first", "second"]);
    assert.equal(queue.pending()[0]?.nextChunk, 1);
    queue.confirmChunk(input.id, 1);
    queue.enqueueInput(input);
    assert.deepEqual(queue.pending(), []);

    queue.enqueueMessage("cron:job:123", 10, ["scheduled"]);
    queue.enqueueMessage("cron:job:123", 10, ["scheduled"]);
    assert.equal(queue.pending().length, 1);
  } finally {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the bridge accepts inputs before returning and resumes prompts and cron output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-telegram-bridge-"));
  const file = join(dir, "telegram.sqlite");
  let queue = new TelegramDeliveryQueue(file);
  const started = Promise.withResolvers<string>();
  const interrupted = Promise.withResolvers<string>();
  const sendStarted = Promise.withResolvers<void>();
  const confirmSend = Promise.withResolvers<void>();
  const sent: { chat_id: number; text: string }[] = [];
  const calls: string[] = [];
  const config = {
    telegramBotToken: "123:fake",
    allowedTelegramUserId: 7,
  } as AgentConfig;
  const makeBridge = (prompt: PhoenixChannelRuntime["prompt"]) => {
    const runtime = {
      resolveTelegramUser: (userId: number) => ({ userId, allowed: true, role: "owner" }),
      conversationForUser: async () => ({ id: 1 }),
      configStore: { get: () => ({ telegram: { liveProgress: false } }) },
      prompt,
    } as unknown as PhoenixChannelRuntime;
    const bridge = createTelegramBridge(config, runtime, queue, (error) => {
      assert.fail(String(error));
    });
    bridge.bot.botInfo = {
      id: 123,
      is_bot: true,
      first_name: "Phoenix",
      username: "phoenix_test_bot",
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      supports_guest_queries: false,
      needs_inline_query_location: false,
      has_topic_sidebar: false,
      can_manage_bots: false,
      supports_join_request_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
      has_topics_enabled: false,
      allows_users_to_create_topics: false,
    };
    bridge.bot.api.config.use(async (_prev, method, payload, signal) => {
      if (method === "getUpdates" && signal && !signal.aborted) {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      }
      if (method === "sendMessage") {
        const message = payload as { chat_id: number; text: string };
        sent.push(message);
        if (message.text === "Finish during shutdown") {
          sendStarted.resolve();
          await confirmSend.promise;
        }
      }
      return { ok: true, result: [] as never };
    });
    return bridge;
  };

  let bridge = makeBridge(async (_text, options) => {
    const id = options?.requestId ?? "";
    calls.push(id);
    started.resolve(id);
    return interrupted.promise;
  });
  const update = {
    update_id: 1,
    message: {
      message_id: 20,
      date: 1,
      chat: { id: 10, type: "private" as const, first_name: "Owner" },
      from: { id: 7, is_bot: false, first_name: "Owner" },
      text: "hello",
    },
  };
  try {
    await bridge.bot.handleUpdate(update);
    assert.equal(queue.pending()[0]?.id, "tg:10:20");
    await bridge.start();
    assert.equal(await started.promise, "tg:10:20");
    await bridge.stop();
    interrupted.resolve("discarded with stopped worker");
    queue.close();

    queue = new TelegramDeliveryQueue(file);
    enqueueTelegramMessage(queue, "cron:1:123", 7, "Scheduled result");
    assert.equal(sent.length, 0);
    bridge = makeBridge(async (text, options) => {
      calls.push(options?.requestId ?? "");
      return text === "shutdown" ? "Finish during shutdown" : "Recovered reply";
    });
    await bridge.bot.handleUpdate(update);
    await bridge.start();
    for (let i = 0; i < 50 && queue.pending().length > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(queue.pending(), []);
    assert.deepEqual(calls, ["tg:10:20", "tg:10:20"]);
    assert.deepEqual(
      sent
        .map(({ chat_id, text }) => [chat_id, text])
        .toSorted((a, b) => Number(a[0]) - Number(b[0])),
      [
        [7, "Scheduled result"],
        [10, "Recovered reply"],
      ],
    );
    await bridge.bot.handleUpdate({
      update_id: 2,
      message: { ...update.message, message_id: 21, text: "shutdown" },
    });
    assert.equal(calls.at(-1), "tg:10:21");
    await sendStarted.promise;
    const stopped = bridge.stop();
    confirmSend.resolve();
    await stopped;
    assert.deepEqual(queue.pending(), []);
  } finally {
    interrupted.resolve("");
    confirmSend.resolve();
    await bridge.stop();
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the bridge exposes skill discovery and owner-gated draft approval", async () => {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-telegram-skills-"));
  const queue = new TelegramDeliveryQueue(join(dir, "telegram.sqlite"));
  const sent: string[] = [];
  const approved: string[] = [];
  let role: "owner" | "guest" = "owner";
  const runtime = {
    resolveTelegramUser: (userId: number) => ({
      userId,
      allowed: true,
      role,
      persona: "main",
    }),
    listSkills: async () => [
      {
        name: "deploy-service",
        title: "Deploy Service",
        description: "Deploy safely",
        executable: true,
        useCount: 2,
        lastUsedAt: 1_700_000_000_000,
      },
    ],
    searchSkills: async (query: string) => {
      assert.equal(query, "deploy");
      return [];
    },
    showSkill: async (name: string) => `# ${name}`,
    approveSkillDraft: async (id: string, name?: string) => {
      approved.push(`${id}:${name ?? ""}`);
      return { name: name ?? id };
    },
  } as unknown as PhoenixChannelRuntime;
  const bridge = createTelegramBridge(
    {
      telegramBotToken: "123:fake",
      allowedTelegramUserId: 7,
    } as AgentConfig,
    runtime,
    queue,
    (error) => assert.fail(String(error)),
  );
  bridge.bot.botInfo = {
    id: 123,
    is_bot: true,
    first_name: "Phoenix",
    username: "phoenix_test_bot",
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    supports_guest_queries: false,
    needs_inline_query_location: false,
    has_topic_sidebar: false,
    can_manage_bots: false,
    supports_join_request_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
    has_topics_enabled: false,
    allows_users_to_create_topics: false,
  };
  bridge.bot.api.config.use(async (_prev, method, payload) => {
    if (method === "sendMessage") {
      sent.push((payload as { text: string }).text);
    }
    return { ok: true, result: [] as never };
  });

  const sendCommand = async (updateId: number, text: string) =>
    bridge.bot.handleUpdate({
      update_id: updateId,
      message: {
        message_id: updateId,
        date: 1,
        chat: { id: 10, type: "private", first_name: "Owner" },
        from: { id: 7, is_bot: false, first_name: "Owner" },
        text,
        entities: [{ type: "bot_command", offset: 0, length: 6 }],
      },
    });

  try {
    await sendCommand(1, "/skill list");
    await sendCommand(2, "/skill search deploy");
    await sendCommand(3, "/skill approve workflow-abc deploy-recovery");
    assert.ok(sent[0]?.includes("deploy-service"));
    assert.equal(sent[1], "No skill matches found.");
    assert.deepEqual(approved, ["workflow-abc:deploy-recovery"]);
    assert.match(sent[2] ?? "", /Published skill "deploy-recovery"/);
    role = "guest";
    await sendCommand(4, "/skill approve workflow-other");
    assert.deepEqual(approved, ["workflow-abc:deploy-recovery"]);
    assert.match(sent[3] ?? "", /requires the owner role/);
  } finally {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mirrors a Shared Main turn once per stable entry id", () => {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-control-ui-mirror-"));
  let queue = new TelegramDeliveryQueue(join(dir, "telegram.sqlite"));
  try {
    queue.enqueueMessage("unrelated", 999, ["not the owner"]);
    for (const role of ["input", "output"] as const) {
      enqueueControlUiTelegramMirror(queue, "web:abc", 10, role, `turn ${role}`);
      enqueueControlUiTelegramMirror(queue, "web:abc", 10, role, `turn ${role}`);
    }
    const pending = queue.pending().filter((row) => row.chatId === 10);
    assert.deepEqual(
      pending.map((row) => row.id),
      ["web:abc:input", "web:abc:output"],
    );
    queue.close();
    queue = new TelegramDeliveryQueue(join(dir, "telegram.sqlite"));
    enqueueControlUiTelegramMirror(queue, "web:abc", 10, "input", "turn input");
    assert.equal(queue.pending().filter((row) => row.chatId === 10).length, 2);
  } finally {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redacts secrets before mirroring shared main turns", () => {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-control-ui-mirror-redact-"));
  const queue = new TelegramDeliveryQueue(join(dir, "telegram.sqlite"));
  try {
    enqueueControlUiTelegramMirror(
      queue,
      "web:secret",
      10,
      "input",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345",
    );
    enqueueControlUiTelegramMirror(
      queue,
      "web:secret",
      10,
      "output",
      "key sk-abcdefghijklmnopqrstuvwx",
    );
    const chunks = queue
      .pending()
      .flatMap((row) => row.chunks ?? [])
      .join("\n");
    assert.ok(!chunks.includes("abcdefghijklmnopqrstuvwxyz012345"));
    assert.ok(!chunks.includes("sk-abcdefghijklmnopqrstuvwx"));
    assert.match(chunks, /\[redacted/);
  } finally {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// #116: a finished receipt was kept forever. A receipt cannot be aged without a timestamp, and the
// table did not have one, so pruning needs both the column (migrated on open) and the clock.
test("prunes completed receipts past the retention window and keeps the rest", () => {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-telegram-prune-"));
  const file = join(dir, "telegram.sqlite");
  let now = 1_700_000_000_000;
  let queue = new TelegramDeliveryQueue(file, { now: () => now });
  try {
    queue.enqueueMessage("old", 10, ["one"]);
    queue.confirmChunk("old", 0);
    assert.equal(queue.pending().length, 0, "the receipt is done");

    // Still inside the window: a crash-time replay may want it.
    now += 1_000;
    assert.equal(queue.pruneCompleted(), 0);

    now += 7 * 24 * 60 * 60 * 1000;
    queue.enqueueMessage("fresh", 10, ["two"]);
    assert.equal(queue.pruneCompleted(), 1);
    assert.equal(queue.pending().length, 1, "the unfinished receipt is never pruned");
    assert.equal(queue.pruneCompleted(), 0);

    // Reopening keeps the migration idempotent and the pending row intact.
    queue.close();
    queue = new TelegramDeliveryQueue(file, { now: () => now });
    assert.deepEqual(
      queue.pending().map((row) => row.id),
      ["fresh"],
    );

    // A row written by an older agent has no `completed_at`; it is treated as expired.
    const legacy = new DatabaseSync(file);
    legacy
      .prepare(
        "INSERT INTO telegram_delivery (id, chat_id, chunks, next_chunk, done) VALUES (?, ?, ?, ?, 1)",
      )
      .run("legacy", 10, '["x"]', 1);
    legacy.close();
    assert.equal(queue.pruneCompleted(), 1);
  } finally {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the pending index is partial so the 1s poll never scans completed receipts", () => {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-telegram-index-"));
  const file = join(dir, "telegram.sqlite");
  let queue = new TelegramDeliveryQueue(file);
  try {
    const readIndex = (): { sql: string; rootpage: number } | undefined => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db
          .prepare("SELECT sql, rootpage FROM sqlite_master WHERE type = 'index' AND name = ?")
          .get("telegram_delivery_pending") as { sql: string; rootpage: number } | undefined;
      } finally {
        db.close();
      }
    };
    // `schema_version` only moves on an actual schema change, so an equal value proves the reopen did
    // not drop and recreate the index.
    const readSchemaVersion = (): number => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return (db.prepare("PRAGMA schema_version").get() as { schema_version: number })
          .schema_version;
      } finally {
        db.close();
      }
    };
    const first = readIndex();
    assert.ok(first !== undefined, "the pending index exists");
    assert.match(first.sql, /WHERE done = 0/);
    const schemaVersion = readSchemaVersion();

    // #116 (P2): reopening must not drop and rebuild an index that is already right.
    queue.close();
    queue = new TelegramDeliveryQueue(file);
    assert.equal(readIndex()?.rootpage, first.rootpage, "the index is still there");
    assert.equal(readSchemaVersion(), schemaVersion, "and it was not rebuilt");
  } finally {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// #116 (P2): a database written before this PR carries the whole-table index. `IF NOT EXISTS` cannot
// change a definition, so that shape is the one case that must be rebuilt.
test("rebuilds a legacy whole-table pending index instead of trusting it", () => {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-telegram-legacy-index-"));
  const file = join(dir, "telegram.sqlite");
  const legacy = new DatabaseSync(file);
  try {
    legacy.exec(`
      CREATE TABLE telegram_delivery (
        id TEXT PRIMARY KEY,
        chat_id INTEGER NOT NULL,
        input TEXT,
        chunks TEXT,
        next_chunk INTEGER NOT NULL DEFAULT 0,
        progress_id INTEGER,
        done INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX telegram_delivery_pending ON telegram_delivery(done);
    `);
  } finally {
    legacy.close();
  }

  const queue = new TelegramDeliveryQueue(file);
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get("telegram_delivery_pending") as { sql: string } | undefined;
      assert.match(row?.sql ?? "", /WHERE done = 0/);
    } finally {
      db.close();
    }
  } finally {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ignores empty/whitespace payloads and stops retrying permanent 400/403 Telegram errors (#247)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-telegram-permanent-4xx-"));
  const file = join(dir, "telegram.sqlite");
  const queue = new TelegramDeliveryQueue(file);
  const attempts = new Map<string, number>();

  const runtime = {
    resolveTelegramUser: (userId: number) => ({ userId, allowed: true, role: "owner" }),
    conversationForUser: async () => ({ id: 1 }),
    configStore: { get: () => ({ telegram: { liveProgress: false } }) },
    prompt: async () => "   \n  ",
  } as unknown as PhoenixChannelRuntime;

  const bridge = createTelegramBridge(
    {
      telegramBotToken: "123:fake",
      allowedTelegramUserId: 7,
    } as AgentConfig,
    runtime,
    queue,
    (error) => assert.fail(String(error)),
  );
  bridge.bot.botInfo = {
    id: 123,
    is_bot: true,
    first_name: "Phoenix",
    username: "phoenix_test_bot",
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    supports_guest_queries: false,
    needs_inline_query_location: false,
    has_topic_sidebar: false,
    can_manage_bots: false,
    supports_join_request_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
    has_topics_enabled: false,
    allows_users_to_create_topics: false,
  };
  bridge.bot.api.config.use(async (_prev, method, payload, signal) => {
    if (method === "getUpdates" && signal && !signal.aborted) {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    }
    if (method === "sendMessage") {
      const { text } = payload as { chat_id: number; text: string };
      attempts.set(text, (attempts.get(text) ?? 0) + 1);
      if (text === "bad-400") {
        throw new GrammyError(
          "Bad Request",
          { ok: false, error_code: 400, description: "Bad Request: chat not found" },
          "sendMessage",
          {},
        );
      }
      if (text === "blocked-403") {
        throw new GrammyError(
          "Forbidden",
          { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" },
          "sendMessage",
          {},
        );
      }
      if (text === "rate-429") {
        throw new GrammyError(
          "Too Many Requests",
          {
            ok: false,
            error_code: 429,
            description: "Too Many Requests: retry after 10",
            parameters: { retry_after: 10 },
          },
          "sendMessage",
          {},
        );
      }
    }
    return { ok: true, result: [] as never };
  });

  try {
    enqueueTelegramMessage(queue, "empty-msg", 10, "");
    enqueueTelegramMessage(queue, "whitespace-msg", 10, "  \n\t ");
    queue.enqueueMessage("empty-direct", 10, ["", "   "]);
    assert.deepEqual(queue.pending(), []);

    // Even if an empty-answer turn runs, it must finish as done instead of looping forever.
    queue.enqueueInput({
      id: "tg:10:99",
      chatId: 10,
      userId: 7,
      text: "hello",
      whenBusy: "followUp",
    });

    enqueueTelegramMessage(queue, "perm-400", 10, "bad-400");
    enqueueTelegramMessage(queue, "perm-403", 10, "blocked-403");
    enqueueTelegramMessage(queue, "temp-429", 10, "rate-429");

    await bridge.start();
    for (let i = 0; i < 50 && queue.pending().length > 1; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.deepEqual(
      queue.pending().map((item) => item.id),
      ["temp-429"],
      "400/403 and empty replies must be marked done while 429 stays pending for retry",
    );
    assert.equal(attempts.get("bad-400"), 1);
    assert.equal(attempts.get("blocked-403"), 1);
    assert.equal(attempts.get("rate-429"), 1);
  } finally {
    await bridge.stop();
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
