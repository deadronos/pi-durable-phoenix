import { redactText } from "@pi-phoenix/core";
import { formatHelpText } from "../command-table.ts";
import { sendChunked } from "../send.ts";
import type { CommandDeps } from "./context.ts";

/** `/start`, `/status`, `/help` and the conversation controls that only touch the active run. */
export function registerStart(deps: CommandDeps): void {
  deps.command("start", async (ctx) => {
    const access = ctx.phoenixAccess!;
    const conv = await deps.runtime.conversationForUser(access);
    const persona = await deps.runtime.getConversationPersona(conv.id);
    await ctx.reply(
      redactText(
        [
          "pi-phoenix is online.",
          `Role: ${access.role} | Persona: ${persona}`,
          ...(await deps.collectStatusLines(access)),
        ].join("\n"),
      ),
    );
  });
}

export function registerHelp(deps: CommandDeps): void {
  deps.command("help", async (ctx) => {
    await ctx.reply(formatHelpText());
  });
}

export function registerStatus(deps: CommandDeps): void {
  deps.command("status", async (ctx) => {
    const access = ctx.phoenixAccess!;
    const conv = await deps.runtime.conversationForUser(access);
    const persona = await deps.runtime.getConversationPersona(conv.id);
    await ctx.reply(
      redactText(
        [
          `Role: ${access.role} (conv #${String(conv.id)})`,
          `Persona: ${persona}`,
          ...(await deps.collectStatusLines(access)),
        ].join("\n"),
      ),
    );
  });
}

export function registerAbort(deps: CommandDeps): void {
  deps.command("abort", async (ctx) => {
    const conv = await deps.runtime.conversationForUser(ctx.phoenixAccess!);
    await deps.runtime.abort(conv.id);
    await ctx.reply("Aborted active run.");
  });
}

export function registerReset(deps: CommandDeps): void {
  deps.command("reset", async (ctx) => {
    const conv = await deps.runtime.conversationForUser(ctx.phoenixAccess!);
    const handoff = ctx.match?.trim() || undefined;
    await deps.runtime.reset(handoff, conv.id);
    await ctx.reply(handoff ? "Context reset with handoff note." : "Context reset.");
  });
}

export function registerCompact(deps: CommandDeps): void {
  deps.command("compact", async (ctx) => {
    const conv = await deps.runtime.conversationForUser(ctx.phoenixAccess!);
    const instructions = ctx.match?.trim() || undefined;
    await ctx.replyWithChatAction("typing");
    const result = await deps.runtime.compact(instructions, conv.id);
    // A compaction summary is model output and can quote file contents.
    await sendChunked((chunk) => ctx.reply(chunk), result);
  });
}

export function registerSteer(deps: CommandDeps): void {
  deps.command("steer", (ctx) => {
    const text = ctx.match?.trim();
    if (!text)
      return ctx
        .reply("Usage: /steer <message to inject into the current run>")
        .then(() => undefined);
    deps.persistInput(ctx, text, "steer");
  });
}

export function registerUsage(deps: CommandDeps): void {
  deps.command("usage", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
    if (!deps.runtime.getUsage) {
      await ctx.reply("Usage tracking is not available.");
      return;
    }
    const usage = await deps.runtime.getUsage();
    const modelLines = Object.entries(usage.models).map(
      ([key, val]) =>
        `• ${key}: ${(val.totalTokens ?? 0).toLocaleString()} tok ($${(val.cost?.total ?? 0).toFixed(4)})`,
    );
    const lines = [
      `📊 Session Usage (active tasks: ${usage.activeTasks})`,
      `Total tokens: ${usage.totals.totalTokens.toLocaleString()} (in=${usage.totals.input.toLocaleString()}, out=${usage.totals.output.toLocaleString()}, cacheR=${usage.totals.cacheRead.toLocaleString()})`,
      `Estimated cost: $${usage.totals.costUsd.toFixed(4)}`,
      ...(modelLines.length > 0 ? ["", "By model:", ...modelLines] : []),
    ];
    await sendChunked((chunk) => ctx.reply(chunk), lines.join("\n"));
  });
}
