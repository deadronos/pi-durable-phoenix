import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AgentConfig } from "@pi-phoenix/core";
import { TelegramDeliveryQueue } from "../src/delivery.ts";
import {
  createTelegramBridge,
  formatConfigSnapshot,
  LIVE_MESSAGE_MAX_CHARS,
  sendChunked,
  splitTelegramMessage,
  type PhoenixChannelRuntime,
} from "../src/telegram.ts";

describe("Telegram output redaction choke point", () => {
  it("redacts secrets before they reach the chat", async () => {
    const sent: string[] = [];
    await sendChunked(
      async (chunk) => {
        sent.push(chunk);
      },
      `deployed with ${["ghp", "_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("")} and TOKEN=abcdefghijklmnopqrst`,
    );
    assert.equal(sent.length, 1);
    assert.ok(!sent[0]!.includes(["ghp", "_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("")));
    assert.ok(!sent[0]!.includes("abcdefghijklmnopqrst"));
    assert.match(sent[0]!, /\[redacted:ghp_…6789\]/);
  });

  it("redacts before splitting, so a secret cannot straddle two messages", async () => {
    const secret = ["sk", "-proj-", "abcdefghijklmnopqrstuvwxyz012345"].join("");
    const text = `${"a".repeat(3_990)} ${secret} tail`;
    const sent: string[] = [];
    await sendChunked(async (chunk) => {
      sent.push(chunk);
    }, text);
    assert.ok(sent.length >= 2, "expected the message to be split");
    for (const chunk of sent) {
      assert.ok(
        !chunk.includes(secret.slice(0, 12)),
        `partial secret leaked: ${chunk.slice(0, 80)}`,
      );
    }
    assert.ok(splitTelegramMessage(text).length >= 2);
  });
});

describe("formatConfigSnapshot (#109)", () => {
  it("scrubs a 7-character VNC password that the text patterns cannot see", async () => {
    const text = formatConfigSnapshot({
      version: 1,
      desktop: { enabled: true, vnc: { enabled: true, port: 5901, password: "abc1234" } },
      mcp: {
        servers: { notion: { enabled: true, command: "npx", env: { NOTION_TOKEN: "ntn_x" } } },
      },
    });
    assert.ok(!text.includes("abc1234"), text);
    assert.ok(!text.includes("ntn_x"), text);
    assert.ok(text.includes('"password": "[redacted]"'), text);
    assert.ok(text.includes('"port": 5901'), text);
  });
});

describe("approval callback and /compact redaction/chunking (#247)", () => {
  const botInfo = {
    id: 123,
    is_bot: true as const,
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

  it("redacts and clamps approval callback editMessageText summaries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-telegram-approval-"));
    const queue = new TelegramDeliveryQueue(join(dir, "telegram.sqlite"));
    const edits: string[] = [];
    const secret = ["sk", "-proj-", "abcdefghijklmnopqrstuvwxyz012345"].join("");
    const longTail = "x".repeat(5_000);
    const runtime = {
      resolveTelegramUser: (userId: number) => ({
        userId,
        allowed: true,
        role: "owner",
        persona: "main",
      }),
      resolveApproval: async (requestId: string) => ({
        ok: true,
        status: "approved",
        summary: requestId === "abc123" ? `token=${secret} ${longTail}` : undefined,
      }),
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
    bridge.bot.botInfo = botInfo;
    bridge.bot.api.config.use(async (_prev, method, payload) => {
      if (method === "editMessageText") {
        edits.push((payload as { text: string }).text);
      }
      return { ok: true, result: true as never };
    });

    try {
      await bridge.bot.handleUpdate({
        update_id: 1,
        callback_query: {
          id: "cb-1",
          from: { id: 7, is_bot: false, first_name: "Owner" },
          chat_instance: "1",
          data: "ap:abc123:y",
          message: {
            message_id: 42,
            date: 1,
            chat: { id: 10, type: "private", first_name: "Owner" },
            text: "Approval required",
          },
        },
      });
      await bridge.bot.handleUpdate({
        update_id: 2,
        callback_query: {
          id: "cb-2",
          from: { id: 7, is_bot: false, first_name: "Owner" },
          chat_instance: "1",
          data: "ap:def456:n",
          message: {
            message_id: 43,
            date: 1,
            chat: { id: 10, type: "private", first_name: "Owner" },
            text: "Approval required",
          },
        },
      });

      assert.equal(edits.length, 2);
      assert.ok(!edits[0]!.includes(secret), "secret must be redacted in editMessageText");
      assert.match(edits[0]!, /\[redacted/);
      assert.ok(
        edits[0]!.length <= "✅ Approved by owner:\n".length + LIVE_MESSAGE_MAX_CHARS,
        `expected clamped length, got ${String(edits[0]!.length)}`,
      );
      assert.ok(edits[0]!.endsWith("…"));
      assert.equal(edits[1], "❌ Denied by owner:\ndef456");
    } finally {
      queue.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("chunks and redacts /compact replies exceeding 4096 characters", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-telegram-compact-"));
    const queue = new TelegramDeliveryQueue(join(dir, "telegram.sqlite"));
    const sent: string[] = [];
    const secret = ["ghp", "_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("");
    const longSummary = `${"summary line\n".repeat(400)}secret=${secret}`;
    const runtime = {
      resolveTelegramUser: (userId: number) => ({
        userId,
        allowed: true,
        role: "owner",
        persona: "main",
      }),
      conversationForUser: async () => ({ id: 1 }),
      compact: async () => longSummary,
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
    bridge.bot.botInfo = botInfo;
    bridge.bot.api.config.use(async (_prev, method, payload) => {
      if (method === "sendMessage") {
        sent.push((payload as { text: string }).text);
      }
      return { ok: true, result: { message_id: sent.length } as never };
    });

    try {
      await bridge.bot.handleUpdate({
        update_id: 1,
        message: {
          message_id: 1,
          date: 1,
          chat: { id: 10, type: "private", first_name: "Owner" },
          from: { id: 7, is_bot: false, first_name: "Owner" },
          text: "/compact",
          entities: [{ type: "bot_command", offset: 0, length: 8 }],
        },
      });
      assert.ok(
        sent.length >= 2,
        `expected multi-chunk /compact reply, got ${String(sent.length)}`,
      );
      for (const chunk of sent) {
        assert.ok(chunk.length <= 4_000);
        assert.ok(!chunk.includes(secret), "secret leaked in /compact chunk");
      }
      assert.match(sent.join("\n"), /\[redacted:ghp_…6789\]/);
    } finally {
      queue.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
