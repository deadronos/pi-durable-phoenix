import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { sendChunked } from "../send.ts";
import type { CommandDeps } from "./context.ts";

/** `/plugins`, `/mcp`, `/cron` and `/heartbeat`: the integrations the agent talks to. */
export function registerPlugins(deps: CommandDeps): void {
  deps.command("plugins", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
    const arg = (ctx.match ?? "").trim().toLowerCase();
    const res =
      arg === "reload" ? await deps.runtime.reloadPlugins?.() : deps.runtime.listPlugins?.();
    if (!res) {
      await ctx.reply("Plugin loader is not enabled.");
      return;
    }
    const lines = [
      arg === "reload" ? "🔄 Reloaded plugins:" : "🔌 Loaded plugins:",
      res.loaded.length > 0 ? res.loaded.map((p) => `• ${p}`).join("\n") : "(none)",
      ...(res.errors.length > 0 ? ["", "Errors:", ...res.errors.map((e) => `⚠️ ${e}`)] : []),
      "",
      "Reload live with: /plugins reload",
    ];
    await sendChunked((chunk) => ctx.reply(chunk), lines.join("\n"));
  });
}

export function registerMcp(deps: CommandDeps): void {
  deps.command("mcp", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
    const arg = (ctx.match ?? "").trim().toLowerCase();
    const servers =
      arg === "reload" ? await deps.runtime.reloadMcp?.() : deps.runtime.mcpStatus?.();
    if (!servers || servers.length === 0) {
      await ctx.reply(
        "No MCP servers configured in phoenix.config.json (`mcp.servers`).\nReload after editing with: /mcp reload",
      );
      return;
    }
    const lines = servers.map(
      (s) =>
        `• ${s.name}: ${s.connected ? `connected (${s.tools} tools)` : `disconnected${s.error ? ` — ${s.error}` : ""}`}`,
    );
    await sendChunked((chunk) => ctx.reply(chunk), lines.join("\n"));
  });
}

export function registerCron(deps: CommandDeps): void {
  deps.command("cron", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
    const raw = (ctx.match ?? "").trim();

    if (!raw || raw === "list") {
      const jobs = await deps.runtime.cronManager.listJobs(BACKGROUND_CONTEXT);
      if (jobs.length === 0) {
        await ctx.reply(
          "No cron jobs scheduled.\nAdd one with: /cron add @every 30m | Check disk space",
        );
        return;
      }
      const lines = jobs.map(
        (j) =>
          `• ${j.id} (${j.name}) — "${j.schedule}" · status=${j.lastStatus ?? "pending"}${j.lastSummary ? ` · ${j.lastSummary.slice(0, 80)}` : ""}`,
      );
      await sendChunked((chunk) => ctx.reply(chunk), lines.join("\n"));
      return;
    }

    if (raw.startsWith("add ")) {
      const rest = raw.slice(4).trim();
      const pipeIdx = rest.indexOf("|");
      if (pipeIdx === -1) {
        await ctx.reply("Usage: /cron add <schedule> | <prompt>");
        return;
      }
      const schedule = rest.slice(0, pipeIdx).trim();
      const promptText = rest.slice(pipeIdx + 1).trim();
      if (!schedule || !promptText) {
        await ctx.reply("Usage: /cron add <schedule> | <prompt>");
        return;
      }
      try {
        const job = await deps.runtime.cronManager.addJob(
          { name: promptText.slice(0, 32), schedule, prompt: promptText },
          BACKGROUND_CONTEXT,
        );
        await ctx.reply(`✅ Scheduled "${job.id}" (${job.schedule}).`);
      } catch (err) {
        await deps.replyRedacted(ctx, `❌ ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    if (raw.startsWith("remove ")) {
      const id = raw.slice(7).trim();
      const ok = await deps.runtime.cronManager.removeJob(id, BACKGROUND_CONTEXT);
      await ctx.reply(ok ? `✅ Removed cron job "${id}".` : `❌ Cron job "${id}" not found.`);
      return;
    }

    await ctx.reply("Usage:\n/cron list\n/cron add <schedule> | <prompt>\n/cron remove <id>");
  });
}

export function registerHeartbeat(deps: CommandDeps): void {
  deps.command("heartbeat", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
    const arg = (ctx.match ?? "").trim().toLowerCase();
    if (arg === "on" || arg === "off") {
      const enabled = arg === "on";
      const updated = deps.runtime.configStore.update((prev) => ({
        ...prev,
        heartbeat: {
          enabled,
          intervalMs: prev.heartbeat?.intervalMs ?? 1_800_000,
          deliverToTelegram: prev.heartbeat?.deliverToTelegram ?? true,
          quietHours: prev.heartbeat?.quietHours,
        },
      }));
      if (!updated.ok) {
        await deps.replyRedacted(ctx, `❌ ${updated.errors.join("; ")}`);
        return;
      }
      await deps.runtime.cronManager.syncHeartbeatJob(updated.value.heartbeat, BACKGROUND_CONTEXT);
      await ctx.reply(`💓 Proactive heartbeat ${enabled ? "enabled" : "disabled"}.`);
      return;
    }

    const hb = deps.runtime.configStore.get().heartbeat;
    await ctx.reply(
      `Heartbeat: ${hb?.enabled ? "enabled" : "disabled"} (interval=${Math.round((hb?.intervalMs ?? 1_800_000) / 1000)}s)\nToggle with /heartbeat on | off`,
    );
  });
}
