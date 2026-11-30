import { Bot } from "grammy";
import type { AgentConfig } from "./config.ts";
import { oppositeSlot } from "./ipc.ts";
import type { PhoenixRuntime } from "./runtime.ts";

const TELEGRAM_MAX_MESSAGE_LEN = 4_000;

export function splitTelegramMessage(text: string): string[] {
  if (text.length <= TELEGRAM_MAX_MESSAGE_LEN) {
    return [text];
  }
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > TELEGRAM_MAX_MESSAGE_LEN) {
    let splitAt = remaining.lastIndexOf("\n", TELEGRAM_MAX_MESSAGE_LEN);
    if (splitAt < TELEGRAM_MAX_MESSAGE_LEN / 2) {
      splitAt = TELEGRAM_MAX_MESSAGE_LEN;
    }
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

async function sendChunked(
  replyFn: (chunk: string) => Promise<unknown>,
  text: string,
): Promise<void> {
  for (const chunk of splitTelegramMessage(text)) {
    await replyFn(chunk);
  }
}

export interface TelegramBridge {
  readonly bot: Bot;
  start(): Promise<void>;
  stop(): Promise<void>;
  sendOwnerMessage(text: string): Promise<void>;
}

export function createTelegramBridge(config: AgentConfig, runtime: PhoenixRuntime): TelegramBridge {
  const bot = new Bot(config.telegramBotToken);

  // Strict single-owner allowlist
  bot.use(async (ctx, next) => {
    const userId = ctx.from?.id;
    if (userId !== config.allowedTelegramUserId) {
      console.warn(
        `[pi-phoenix] Ignored message from unauthorized Telegram user: ${String(userId)}`,
      );
      return;
    }
    await next();
  });

  bot.command("start", async (ctx) => {
    await ctx.reply(
      `pi-phoenix is online.\nSlot: ${config.slot} (gen ${config.generation})\nStaging: ${oppositeSlot(config.slot)}\nModel: ${config.provider}/${config.modelId}`,
    );
  });

  bot.command("status", async (ctx) => {
    await ctx.reply(
      [
        `Slot: ${config.slot} (gen ${config.generation})`,
        `Staging: ${oppositeSlot(config.slot)} (${config.stagingDir})`,
        `Model: ${config.provider}/${config.modelId}`,
        `PID: ${process.pid}`,
      ].join("\n"),
    );
  });

  bot.command("abort", async (ctx) => {
    await runtime.abort();
    await ctx.reply("Aborted active run.");
  });

  bot.command("reset", async (ctx) => {
    const handoff = ctx.match?.trim() || undefined;
    await runtime.reset(handoff);
    await ctx.reply(handoff ? "Context reset with handoff note." : "Context reset.");
  });

  bot.command("compact", async (ctx) => {
    const instructions = ctx.match?.trim() || undefined;
    await ctx.replyWithChatAction("typing");
    const result = await runtime.compact(instructions);
    await ctx.reply(result);
  });

  bot.command("steer", async (ctx) => {
    const text = ctx.match?.trim();
    if (!text) {
      await ctx.reply("Usage: /steer <message to inject into the current run>");
      return;
    }
    const requestId = `tg:${ctx.chat.id}:${ctx.message?.message_id ?? Date.now()}`;
    const reply = await runtime.prompt(text, { requestId, whenBusy: "steer" });
    await sendChunked((chunk) => ctx.reply(chunk), reply);
  });

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim();
    if (!text || text.startsWith("/")) return;

    const requestId = `tg:${ctx.chat.id}:${ctx.message.message_id}`;

    const typingTimer = setInterval(() => {
      void ctx.replyWithChatAction("typing").catch(() => undefined);
    }, 4_000);
    void ctx.replyWithChatAction("typing").catch(() => undefined);

    try {
      const answer = await runtime.prompt(text, { requestId, whenBusy: "followUp" });
      await sendChunked((chunk) => ctx.reply(chunk), answer);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await ctx.reply(`Error: ${message}`);
    } finally {
      clearInterval(typingTimer);
    }
  });

  bot.catch((err) => {
    console.error("[pi-phoenix] Telegram bot error:", err.error);
  });

  let startPromise: Promise<void> | undefined;

  return {
    bot,
    async start() {
      await bot.init();
      startPromise = bot.start({
        drop_pending_updates: false,
        onStart: (botInfo) => {
          console.log(`[pi-phoenix] Telegram polling active as @${botInfo.username}`);
        },
      });
    },
    async stop() {
      await bot.stop();
      if (startPromise !== undefined) {
        await startPromise.catch(() => undefined);
      }
    },
    async sendOwnerMessage(text: string) {
      await sendChunked((chunk) => bot.api.sendMessage(config.allowedTelegramUserId, chunk), text);
    },
  };
}
