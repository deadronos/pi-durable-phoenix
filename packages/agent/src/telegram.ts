import { Bot, type Context as GrammyContext } from "grammy";
import type { AgentConfig } from "./config.ts";
import { oppositeSlot } from "./ipc.ts";
import { sanitizePersonaName } from "./personas.ts";
import type { UserRole } from "./phoenix-config.ts";
import type { ResolvedUserAccess } from "./roles.ts";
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

interface PhoenixContext extends GrammyContext {
  phoenixAccess?: ResolvedUserAccess;
}

export function createTelegramBridge(config: AgentConfig, runtime: PhoenixRuntime): TelegramBridge {
  const bot = new Bot<PhoenixContext>(config.telegramBotToken);

  // RBAC lookup middleware
  bot.use(async (ctx, next) => {
    const userId = ctx.from?.id;
    if (userId === undefined) {
      return;
    }
    const access = runtime.resolveTelegramUser(userId);
    if (!access.allowed) {
      console.warn(
        `[pi-phoenix] Ignored message from unauthorized Telegram user: ${String(userId)}`,
      );
      return;
    }
    ctx.phoenixAccess = access;
    await next();
  });

  const requireOwner = async (ctx: PhoenixContext): Promise<ResolvedUserAccess | undefined> => {
    const access = ctx.phoenixAccess;
    if (!access || access.role !== "owner") {
      await ctx.reply("⛔ This command requires the `owner` role.");
      return undefined;
    }
    return access;
  };

  bot.command("start", async (ctx) => {
    const access = ctx.phoenixAccess!;
    const conv = await runtime.conversationForUser(access);
    const persona = await runtime.getConversationPersona(conv.id);
    const behavior = runtime.configStore.get();
    await ctx.reply(
      [
        "pi-phoenix is online.",
        `Role: ${access.role} | Persona: ${persona}`,
        `Slot: ${config.slot} (gen ${config.generation}) | Staging: ${oppositeSlot(config.slot)}`,
        `Model: ${behavior.model.provider}/${behavior.model.modelId}`,
      ].join("\n"),
    );
  });

  bot.command("status", async (ctx) => {
    const access = ctx.phoenixAccess!;
    const conv = await runtime.conversationForUser(access);
    const persona = await runtime.getConversationPersona(conv.id);
    const behavior = runtime.configStore.get();
    await ctx.reply(
      [
        `Role: ${access.role} (conv #${conv.id})`,
        `Persona: ${persona}`,
        `Slot: ${config.slot} (gen ${config.generation})`,
        ...(access.role === "owner"
          ? [`Staging: ${oppositeSlot(config.slot)} (${config.stagingDir})`, `PID: ${process.pid}`]
          : []),
        `Model: ${behavior.model.provider}/${behavior.model.modelId}`,
      ].join("\n"),
    );
  });

  bot.command("config", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    const behavior = runtime.configStore.get();
    await sendChunked(
      (chunk) => ctx.reply(chunk),
      `Current phoenix.config.json:\n${JSON.stringify(behavior, null, 2)}`,
    );
  });

  bot.command("roles", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    const behavior = runtime.configStore.get();
    const lines = [
      `Allowlist only: ${behavior.roles.allowlistOnly} | Default role: ${behavior.roles.defaultRole}`,
      "",
      "Users:",
      ...Object.entries(behavior.roles.users).map(
        ([id, rule]) =>
          `- ${id}: ${rule.role} (persona=${rule.persona ?? behavior.personas.defaultPersona}${rule.note ? ` · ${rule.note}` : ""})`,
      ),
    ];
    await ctx.reply(lines.join("\n"));
  });

  bot.command("allow", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    const parts = (ctx.match ?? "").trim().split(/\s+/).filter(Boolean);
    const targetId = parts[0];
    const roleRaw = (parts[1] ?? "trusted").toLowerCase();
    if (!targetId || !/^\d+$/.test(targetId)) {
      await ctx.reply("Usage: /allow <telegram_user_id> [trusted|guest|owner]");
      return;
    }
    if (roleRaw !== "owner" && roleRaw !== "trusted" && roleRaw !== "guest") {
      await ctx.reply("Invalid role. Choose one of: owner, trusted, guest.");
      return;
    }
    const role: UserRole = roleRaw;
    const result = runtime.configStore.update((prev) => ({
      ...prev,
      roles: {
        ...prev.roles,
        users: {
          ...prev.roles.users,
          [targetId]: {
            role,
            persona: prev.roles.users[targetId]?.persona ?? prev.personas.defaultPersona,
          },
        },
      },
    }));
    if (!result.ok) {
      await ctx.reply(`Failed to update role: ${result.errors.join("; ")}`);
      return;
    }
    await ctx.reply(`✅ User ${targetId} is now "${role}".`);
  });

  bot.command("revoke", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    const targetId = (ctx.match ?? "").trim();
    if (!targetId || !/^\d+$/.test(targetId)) {
      await ctx.reply("Usage: /revoke <telegram_user_id>");
      return;
    }
    if (Number.parseInt(targetId, 10) === config.allowedTelegramUserId) {
      await ctx.reply("⛔ Cannot revoke the primary owner from ALLOWED_TELEGRAM_USER_ID.");
      return;
    }
    const result = runtime.configStore.update((prev) => {
      const nextUsers = { ...prev.roles.users };
      delete nextUsers[targetId];
      return {
        ...prev,
        roles: {
          ...prev.roles,
          users: nextUsers,
        },
      };
    });
    if (!result.ok) {
      await ctx.reply(`Failed to revoke user: ${result.errors.join("; ")}`);
      return;
    }
    await ctx.reply(`✅ Revoked access for user ${targetId}.`);
  });

  bot.command("persona", async (ctx) => {
    const access = ctx.phoenixAccess!;
    const conv = await runtime.conversationForUser(access);
    const arg = (ctx.match ?? "").trim();

    if (!arg) {
      const active = await runtime.getConversationPersona(conv.id);
      const all = runtime.personaManager.listPersonas();
      await ctx.reply(
        `Active persona: ${active}\nAvailable personas: ${all.join(", ")}\nSwitch with /persona <name>`,
      );
      return;
    }

    const targetName = sanitizePersonaName(arg);
    const exists = runtime.personaManager.personaExists(targetName);
    if (!exists && access.role !== "owner") {
      await ctx.reply(
        `⛔ Persona "${targetName}" does not exist. Only an owner can create new personas.`,
      );
      return;
    }

    const assigned = await runtime.setConversationPersona(conv.id, targetName);
    await ctx.reply(
      exists
        ? `✅ Switched persona to "${assigned}".`
        : `✅ Created & switched to new persona "${assigned}" at ${runtime.personaManager.getPersonasDir()}/${assigned}/`,
    );
  });

  bot.command("abort", async (ctx) => {
    const conv = await runtime.conversationForUser(ctx.phoenixAccess!);
    await runtime.abort(conv.id);
    await ctx.reply("Aborted active run.");
  });

  bot.command("reset", async (ctx) => {
    const conv = await runtime.conversationForUser(ctx.phoenixAccess!);
    const handoff = ctx.match?.trim() || undefined;
    await runtime.reset(handoff, conv.id);
    await ctx.reply(handoff ? "Context reset with handoff note." : "Context reset.");
  });

  bot.command("compact", async (ctx) => {
    const conv = await runtime.conversationForUser(ctx.phoenixAccess!);
    const instructions = ctx.match?.trim() || undefined;
    await ctx.replyWithChatAction("typing");
    const result = await runtime.compact(instructions, conv.id);
    await ctx.reply(result);
  });

  bot.command("steer", async (ctx) => {
    const text = ctx.match?.trim();
    if (!text) {
      await ctx.reply("Usage: /steer <message to inject into the current run>");
      return;
    }
    const conv = await runtime.conversationForUser(ctx.phoenixAccess!);
    const requestId = `tg:${ctx.chat.id}:${ctx.message?.message_id ?? Date.now()}`;
    const reply = await runtime.prompt(text, {
      requestId,
      whenBusy: "steer",
      conversationId: conv.id,
    });
    await sendChunked((chunk) => ctx.reply(chunk), reply);
  });

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim();
    if (!text || text.startsWith("/")) return;

    const conv = await runtime.conversationForUser(ctx.phoenixAccess!);
    const requestId = `tg:${ctx.chat.id}:${ctx.message.message_id}`;

    const typingTimer = setInterval(() => {
      void ctx.replyWithChatAction("typing").catch(() => undefined);
    }, 4_000);
    void ctx.replyWithChatAction("typing").catch(() => undefined);

    try {
      const answer = await runtime.prompt(text, {
        requestId,
        whenBusy: "followUp",
        conversationId: conv.id,
      });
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
