import {
  redactAndClamp,
  redactText,
  type AgentConfig,
  type ResolvedUserAccess,
} from "@pi-phoenix/core";
import { Bot, GrammyError, InlineKeyboard } from "grammy";
import { TELEGRAM_COMMAND_GROUPS } from "./command-table.ts";
import type { CommandDeps, PhoenixContext } from "./commands/context.ts";
import {
  registerAllow,
  registerBackup,
  registerConfig,
  registerPersona,
  registerRevoke,
  registerRoles,
} from "./commands/data.ts";
import { registerDeploy, registerRebuild } from "./commands/deploy.ts";
import {
  registerAbort,
  registerCompact,
  registerHelp,
  registerReset,
  registerStart,
  registerStatus,
  registerSteer,
  registerUsage,
} from "./commands/everyday.ts";
import {
  registerCron,
  registerHeartbeat,
  registerMcp,
  registerPlugins,
} from "./commands/integrations.ts";
import {
  registerAgent,
  registerAgents,
  registerMemory,
  registerResume,
  registerSkill,
} from "./commands/sessions.ts";
import { formatStatusLines } from "./format/status-lines.ts";
import { LIVE_MESSAGE_MAX_CHARS, sendChunked, splitTelegramMessage } from "./send.ts";
import type { ApprovalPromptPayload, PhoenixChannelRuntime, TelegramBridge } from "./types.ts";
import type { TelegramDeliveryQueue, TelegramInput } from "./delivery.ts";

class TelegramInputPersistenceError extends Error {}

/** Owner-gated commands share one refusal sentence, so the wording cannot drift between them. */
async function requireOwner(ctx: PhoenixContext): Promise<ResolvedUserAccess | undefined> {
  const access = ctx.phoenixAccess;
  if (!access || access.role !== "owner") {
    await ctx.reply("⛔ This command requires the owner role.");
    return undefined;
  }
  return access;
}

/** GrammY throws non-Error values; log a redacted message rather than a raw object dump. */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

function isPermanentTelegramError(error: unknown): error is GrammyError {
  if (!(error instanceof GrammyError)) return false;
  return (
    error.error_code >= 400 &&
    error.error_code < 500 &&
    error.error_code !== 401 &&
    error.error_code !== 408 &&
    error.error_code !== 409 &&
    error.error_code !== 429
  );
}

/**
 * Reply with redacted text (#121 review): the shared error wrapper redacts, but inline `catch`
 * blocks interpolated `err.message` and model output straight into `ctx.reply`. Model output is the
 * risky case — a compaction summary can quote file contents.
 */
async function replyRedacted(
  ctx: { reply: (text: string) => Promise<unknown> },
  text: string,
): Promise<void> {
  const redacted = redactText(text);
  if (redacted.trim().length === 0) return;
  await ctx.reply(redacted).catch(() => undefined);
}

export function createTelegramBridge(
  config: AgentConfig,
  runtime: PhoenixChannelRuntime,
  queue: TelegramDeliveryQueue,
  onPollingError: (error: unknown) => void,
): TelegramBridge {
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

  // #121: one registration point, so a test can assert that everything /help and setMyCommands
  // advertise actually has a handler (a menu entry that is silently dropped is the bug).
  const registeredCommands = new Set<string>();
  function command(
    name: string,
    handler: (ctx: PhoenixContext & { match: string }) => unknown,
  ): void {
    registeredCommands.add(name);
    bot.command(name, handler);
  }

  // #121: an exception inside /deploy or /skill used to only reach stderr, leaving the chat with
  // no reply at all. The wrapper answers with a redacted message; the error is still logged.
  bot.use(async (ctx, next) => {
    try {
      await next();
    } catch (error) {
      if (error instanceof TelegramInputPersistenceError) throw error;
      console.error("[pi-phoenix] Telegram command failed:", redactText(errorText(error)));
      const detail = redactAndClamp(error instanceof Error ? error.message : String(error), 500);
      await ctx.reply(`❌ That command failed: ${detail}`).catch(() => undefined);
    }
  });

  async function collectStatusLines(access: ResolvedUserAccess): Promise<string[]> {
    const behavior = runtime.configStore.get();
    return formatStatusLines({
      slot: config.slot,
      generation: config.generation,
      owner: access.role === "owner",
      pid: process.pid,
      stagingDir: config.stagingDir,
      hotZone: runtime.hotZoneStatus?.(),
      providerAuth: runtime.openCodeAuthSummary?.(),
      model: `${behavior.model.provider}/${behavior.model.modelId}`,
      compaction: runtime.compactionStatus?.(),
      configHealth: runtime.configHealth?.(),
      toolExposure: runtime.toolExposure?.(),
      thinking: runtime.thinking?.(),
      toolUsage: await runtime.toolUsage?.(),
      decisionModel: access.role === "owner" ? await runtime.decisionModelStatus?.() : undefined,
      backups: runtime.backupStatus?.(),
      interruptedSessions:
        access.role === "owner"
          ? (await runtime.sessions?.())?.filter(
              (session) => session.state === "interrupted" && session.continuable === true,
            ).length
          : undefined,
    });
  }

  const deps: CommandDeps = {
    runtime,
    config,
    command,
    requireOwner,
    collectStatusLines,
    replyRedacted,
    persistInput,
  };

  // Registration order is the pre-split order, kept deliberately: it is the order these handlers
  // were added in /help's history, and reordering would make the diff harder to trust.
  registerStart(deps);
  registerHelp(deps);
  registerStatus(deps);
  registerDeploy(deps);
  registerRebuild(deps);
  registerAgents(deps);
  registerAgent(deps);
  registerResume(deps);
  registerConfig(deps);
  registerRoles(deps);
  registerAllow(deps);
  registerRevoke(deps);
  registerPersona(deps);
  registerPlugins(deps);
  registerSkill(deps);
  registerMcp(deps);
  registerCron(deps);
  registerHeartbeat(deps);
  registerMemory(deps);
  registerAbort(deps);
  registerReset(deps);
  registerCompact(deps);
  registerSteer(deps);
  registerUsage(deps);
  registerBackup(deps);

  bot.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data;
    const match = /^ap:([a-f0-9]+):(y|n)$/.exec(data);
    if (!match) {
      await ctx.answerCallbackQuery({ text: "Unknown action." });
      return;
    }
    if (ctx.phoenixAccess?.role !== "owner") {
      await ctx.answerCallbackQuery({
        text: "⛔ Only the owner can approve or deny tool calls.",
        show_alert: true,
      });
      return;
    }
    const requestId = match[1]!;
    const allow = match[2] === "y";
    const result = await runtime.resolveApproval?.(requestId, allow, String(ctx.from.id));
    if (!result || !result.ok) {
      await ctx.answerCallbackQuery({
        text: `Approval already resolved or expired (${result?.status ?? "unavailable"}).`,
      });
      return;
    }
    const label = allow ? "✅ Approved" : "❌ Denied";
    await ctx.answerCallbackQuery({ text: `${label} tool call.` });
    await ctx
      .editMessageText(
        `${label} by owner:\n${redactAndClamp(result.summary ?? requestId, LIVE_MESSAGE_MAX_CHARS)}`,
        {
          reply_markup: undefined,
        },
      )
      .catch(() => undefined);
  });

  const inFlight = new Set<string>();
  const activeSends = new Set<Promise<void>>();
  const retryAt = new Map<string, number>();
  let deliveryTimer: NodeJS.Timeout | undefined;
  let startPromise: Promise<void> | undefined;
  let stopping = false;

  function persistInput(ctx: PhoenixContext, text: string, whenBusy: TelegramInput["whenBusy"]) {
    if (!ctx.chat || !ctx.message || !ctx.phoenixAccess || stopping) return;
    const chatId = ctx.chat.id;
    try {
      queue.enqueueInput({
        id: `tg:${chatId}:${ctx.message.message_id}`,
        chatId,
        userId: ctx.phoenixAccess.userId,
        text,
        whenBusy,
      });
    } catch (error) {
      // Fail polling before grammY advances its offset past an input we could not store.
      throw new TelegramInputPersistenceError("Unable to persist Telegram input", { cause: error });
    }
    if (deliveryTimer !== undefined) drain();
  }

  bot.on("message:text", (ctx) => {
    const text = ctx.message.text.trim();
    if (text.startsWith("/")) {
      // #121: an unknown slash command used to be dropped without any reply.
      void ctx.reply("Unknown command. Try /help.").catch(() => undefined);
      return;
    }
    if (text) persistInput(ctx, text, "followUp");
  });

  async function generateReply(input: TelegramInput, initialProgressId: number | null) {
    const { chatId, id } = input;
    let progressId = initialProgressId;
    let lastProgressSentAt = 0;
    let lastProgressText = "";
    let progressChain = Promise.resolve();
    const settings = runtime.configStore.get().telegram;
    const throttleMs = Math.max(0, settings?.progressThrottleMs ?? 1_500);
    const type = () => {
      if (!stopping) void bot.api.sendChatAction(chatId, "typing").catch(() => undefined);
    };
    const typingTimer = setInterval(type, 4_000);
    type();

    // #121: the old throttle only applied after the first sendMessage had returned. While that
    // initial send was in flight every status update queued another unthrottled send, and the
    // last update could be dropped entirely. One slot, one in-flight send, and a trailing-edge
    // flush: the newest text always gets a chance to land, but never more than one at a time.
    let progressPending: string | null = null;
    let progressSending = false;
    let progressTimer: NodeJS.Timeout | null = null;

    const flushProgress = (): void => {
      if (progressTimer !== null) {
        clearTimeout(progressTimer);
        progressTimer = null;
      }
      if (stopping || progressSending || progressPending === null) return;
      // The first message is not throttled (there is nothing to rate-limit yet); edits are.
      const wait =
        progressId === null ? 0 : Math.max(0, lastProgressSentAt + throttleMs - Date.now());
      if (wait > 0) {
        progressTimer = setTimeout(() => {
          progressTimer = null;
          flushProgress();
        }, wait);
        progressTimer.unref();
        return;
      }
      const safeText = progressPending;
      progressPending = null;
      lastProgressSentAt = Date.now();
      progressSending = true;
      progressChain = progressChain
        .then(async () => {
          if (stopping) return;
          try {
            if (progressId === null) {
              const sent = await bot.api.sendMessage(chatId, safeText);
              if (stopping) return;
              progressId = sent.message_id;
              queue.saveProgress(id, progressId);
            } else {
              await bot.api.editMessageText(chatId, progressId, safeText);
            }
          } catch {
            // Live status is best-effort. The durable final reply still runs.
          }
        })
        .finally(() => {
          progressSending = false;
          // Trailing edge: text queued while the send was in flight is not lost.
          if (!stopping) flushProgress();
        });
    };

    const onProgress = (statusText: string) => {
      if (stopping) return;
      const safeText = redactAndClamp(statusText, LIVE_MESSAGE_MAX_CHARS);
      if (safeText.trim().length === 0) return;
      if (safeText === lastProgressText && progressPending === null) return;
      lastProgressText = safeText;
      progressPending = safeText;
      flushProgress();
    };

    let answer: string;
    try {
      const access = runtime.resolveTelegramUser(input.userId);
      if (!access.allowed) {
        answer = "This request was canceled because your access changed.";
      } else {
        const conversation = await runtime.conversationForUser(access);
        if (stopping) return undefined;
        answer = await runtime.prompt(input.text, {
          requestId: id,
          conversationId: conversation.id,
          whenBusy: input.whenBusy,
          onProgress:
            input.whenBusy === "followUp" && (settings?.liveProgress ?? true)
              ? onProgress
              : undefined,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      answer = redactAndClamp(`⏹ Failed: ${message}`, LIVE_MESSAGE_MAX_CHARS);
    } finally {
      clearInterval(typingTimer);
    }

    if (progressTimer !== null) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
    progressPending = null;
    await progressChain;
    if (stopping) return undefined;
    const chunks = splitTelegramMessage(redactText(answer));
    queue.saveReply(id, chunks);
    if (chunks.length === 0) return undefined;
    return { chunks, progressId };
  }

  async function deliver(item: ReturnType<TelegramDeliveryQueue["pending"]>[number]) {
    const reply = item.input === null ? item : await generateReply(item.input, item.progressId);
    if (!reply?.chunks) return;
    if (item.nextChunk >= reply.chunks.length) {
      queue.markDone(item.id);
      return;
    }

    for (let index = item.nextChunk; index < reply.chunks.length; index++) {
      if (stopping) return;
      const chunk = reply.chunks[index]!;
      if (chunk.trim().length === 0) {
        queue.confirmChunk(item.id, index);
        continue;
      }
      const send = (async () => {
        if (index === 0 && reply.progressId !== null) {
          try {
            await bot.api.editMessageText(item.chatId, reply.progressId, chunk);
          } catch (error) {
            if (!(error instanceof GrammyError) || error.error_code !== 400) throw error;
            // Repeating a confirmed edit is safe. Fall back to a new message if the
            // old progress message was removed or can no longer be edited.
            if (!error.description.includes("message is not modified")) {
              await bot.api.sendMessage(item.chatId, chunk);
            }
          }
        } else {
          await bot.api.sendMessage(item.chatId, chunk);
        }
        queue.confirmChunk(item.id, index);
      })();
      activeSends.add(send);
      try {
        await send;
      } finally {
        activeSends.delete(send);
      }
    }
  }

  function drain() {
    if (stopping) return;
    // #116: completed receipts used to be kept forever. One bounded pass per poll (1/s) drains a
    // backlog without ever letting the delete grow into the stall it replaces.
    try {
      queue.pruneCompleted();
    } catch (error) {
      console.error(
        `[pi-phoenix] Telegram receipt pruning failed: ${redactText(error instanceof Error ? error.message : String(error))}`,
      );
    }
    for (const item of queue.pending()) {
      if (inFlight.has(item.id) || (retryAt.get(item.id) ?? 0) > Date.now()) continue;
      inFlight.add(item.id);
      void deliver(item)
        .then(() => retryAt.delete(item.id))
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          if (isPermanentTelegramError(error)) {
            retryAt.delete(item.id);
            if (!stopping) {
              try {
                queue.markDone(item.id);
              } catch {
                // Ignore DB errors if shutting down concurrently.
              }
            }
            console.error(
              `[pi-phoenix] Telegram delivery dropped permanently (${String(error.error_code)}): ${redactText(message)}`,
            );
            return;
          }
          const retryAfter =
            error instanceof GrammyError ? error.parameters.retry_after : undefined;
          retryAt.set(item.id, Date.now() + Math.max(5, retryAfter ?? 0) * 1_000);
          console.error(`[pi-phoenix] Telegram delivery pending: ${redactText(message)}`);
        })
        .finally(() => inFlight.delete(item.id));
    }
  }

  bot.catch((err) => {
    if (err.error instanceof TelegramInputPersistenceError) throw err.error;
    console.error("[pi-phoenix] Telegram bot error:", redactText(errorText(err.error)));
  });

  return {
    bot,
    registeredCommands: () => [...registeredCommands].toSorted(),
    async start() {
      await bot.init();
      // Phone ☰ menu. Failures are cosmetic: never block startup on it.
      await bot.api
        .setMyCommands(
          TELEGRAM_COMMAND_GROUPS.flatMap((group) => group.commands).map(([name, description]) => ({
            command: name,
            description: description.length > 120 ? `${description.slice(0, 117)}…` : description,
          })),
        )
        .catch((err: unknown) => {
          console.error("[pi-phoenix] setMyCommands failed:", redactText(errorText(err)));
        });
      startPromise = bot
        .start({
          drop_pending_updates: false,
          onStart: (botInfo) => {
            console.log(`[pi-phoenix] Telegram polling active as @${botInfo.username}`);
          },
        })
        .catch(onPollingError);
      deliveryTimer = setInterval(drain, 1_000);
      deliveryTimer.unref();
      drain();
    },
    async stop() {
      stopping = true;
      clearInterval(deliveryTimer);
      try {
        await bot.stop();
        await startPromise;
      } finally {
        // Keep the database open for confirmed sends, without waiting on model turns.
        await Promise.allSettled(activeSends);
      }
    },
    async sendOwnerMessage(text: string) {
      await sendChunked((chunk) => bot.api.sendMessage(config.allowedTelegramUserId, chunk), text);
    },
    async sendApprovalPrompt(request: ApprovalPromptPayload) {
      const keyboard = new InlineKeyboard()
        .text("✅ Approve", `ap:${request.requestId}:y`)
        .text("❌ Deny", `ap:${request.requestId}:n`);
      const secondsLeft = Math.max(1, Math.round((request.expiresAt - Date.now()) / 1_000));
      await bot.api.sendMessage(
        config.allowedTelegramUserId,
        [
          `🔐 Approval required for tool "${request.toolName}":`,
          redactAndClamp(request.summary, LIVE_MESSAGE_MAX_CHARS),
          "",
          `Expires in ~${secondsLeft}s (auto-denied on timeout).`,
        ].join("\n"),
        { reply_markup: keyboard },
      );
    },
  };
}
