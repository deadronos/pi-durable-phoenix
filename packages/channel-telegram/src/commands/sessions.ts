import { DEFAULT_SESSION_SUPERVISOR, formatSessionPrunePlan } from "@pi-phoenix/core";
import { sendChunked } from "../send.ts";
import { formatSessionBlocks } from "../format/session-blocks.ts";
import type { CommandDeps } from "./context.ts";

/** `/agents`, `/agent`, `/resume`, `/memory` and `/skill`: the session and memory surface. */
export function registerAgents(deps: CommandDeps): void {
  deps.command("agents", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
    if (deps.runtime.sessions === undefined) {
      await ctx.reply("Sessions are not available in this build.");
      return;
    }
    const match = (ctx.match ?? "").trim();
    if (match.startsWith("lease")) {
      if (deps.runtime.breakLease === undefined) {
        await ctx.reply("Lease controls are not available in this build.");
        return;
      }
      if (!match.includes("--break")) {
        const lease = await deps.runtime.leaseStatus?.();
        await ctx.reply(
          lease === undefined || lease.holder === null
            ? "No staging lease is held."
            : `Staging lease held by ${lease.holder} (expires in ${String(Math.max(0, Math.round((lease.expiresAt - Date.now()) / 1000)))}s). Use /agents lease --break to clear a wedged one.`,
        );
        return;
      }
      const result = await deps.runtime.breakLease("force-released via /agents lease --break");
      await ctx.reply(
        result.released === null
          ? "No staging lease is held."
          : `🧹 Cleared the staging lease held by ${result.released}.`,
      );
      return;
    }
    if (match === "prune" || match === "prune --dry-run") {
      if (deps.runtime.pruneSessions === undefined) {
        await ctx.reply("Retention is not available in this build.");
        return;
      }
      const result = await deps.runtime.pruneSessions({ dryRun: match.includes("--dry-run") });
      await ctx.reply(
        [
          result.applied ? "🧹 Retention applied." : "🧹 Dry run — nothing changed.",
          formatSessionPrunePlan(result.plan),
        ].join("\n"),
      );
      return;
    }
    const sessions = await deps.runtime.sessions();
    if (sessions.length === 0) {
      await ctx.reply(
        "No sessions recorded yet. Spawn one and ask the agent to background a task.",
      );
      return;
    }
    const lease = await deps.runtime.leaseStatus?.();
    const active = sessions.filter(
      (session) => session.kind !== "main" && session.state === "running",
    );
    const header: string[] = [];
    if (lease !== undefined && lease.holder !== null) {
      const secondsLeft = Math.max(0, Math.round((lease.expiresAt - Date.now()) / 1_000));
      header.push(`Staging lease: ${lease.holder} (releases in ${String(secondsLeft)}s)`);
    }
    header.push(
      `${String(active.length)} running of ${String(sessions.length)} session(s)${
        lease?.holder == null ? " · no write lease held" : ""
      }`,
    );

    const lines = formatSessionBlocks(
      sessions,
      Date.now(),
      deps.runtime.supervisorConfig?.() ?? DEFAULT_SESSION_SUPERVISOR,
    );
    await sendChunked((chunk) => ctx.reply(chunk), `${header.join("\n")}\n\n${lines.join("\n\n")}`);
  });
}

export function registerAgent(deps: CommandDeps): void {
  deps.command("agent", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
    if (deps.runtime.steerSession === undefined) {
      await ctx.reply("Sessions are not available in this build.");
      return;
    }
    const [key, ...rest] = (ctx.match ?? "").trim().split(/\s+/);
    if (key === undefined || key === "" || rest.length === 0) {
      await ctx.reply("Usage: /agent <session-key> <message>");
      return;
    }
    const result = await deps.runtime.steerSession(key, rest.join(" "));
    await deps.replyRedacted(
      ctx,
      result.ok ? `Steered ${key}.` : `Failed: ${result.error ?? "unknown error"}`,
    );
  });
}

export function registerResume(deps: CommandDeps): void {
  deps.command("resume", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
    if (deps.runtime.continueSession === undefined) {
      await ctx.reply("Sessions are not available in this build.");
      return;
    }
    const key = (ctx.match ?? "").trim();
    if (key === "") {
      await ctx.reply("Usage: /resume <session-key> (see /agents for a row marked resumable)");
      return;
    }
    const result = await deps.runtime.continueSession(key);
    await deps.replyRedacted(
      ctx,
      result.ok
        ? `▶️ Resumed ${key}. Its report arrives when the run settles.`
        : `Failed: ${result.error ?? "unknown error"}`,
    );
  });
}

export function registerMemory(deps: CommandDeps): void {
  deps.command("memory", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
    const query = (ctx.match ?? "").trim();
    if (!query) {
      const files = deps.runtime.memoryManager.listFiles();
      await ctx.reply(
        files.length > 0
          ? `Memory files:\n${files.map((f) => `• ${f}`).join("\n")}\n\nSearch with: /memory <query>`
          : "No memory files yet. Search with: /memory <query>",
      );
      return;
    }
    const hits = deps.runtime.memoryManager.search(query, 6);
    if (hits.length === 0) {
      await ctx.reply("No memory matches found.");
      return;
    }
    const text = hits.map((h) => `• ${h.path} (${h.heading}):\n${h.snippet}`).join("\n\n");
    await sendChunked((chunk) => ctx.reply(chunk), text);
  });
}

export function registerSkill(deps: CommandDeps): void {
  deps.command("skill", async (ctx) => {
    const raw = (ctx.match ?? "").trim();
    const [action = "list", ...parts] = raw.split(/\s+/);

    if (action === "list" || action === "search") {
      if (action === "search" && parts.length === 0) {
        await ctx.reply("Usage: /skill search <query>");
        return;
      }
      const skills =
        action === "search"
          ? await deps.runtime.searchSkills?.(parts.join(" "))
          : await deps.runtime.listSkills?.();
      if (skills === undefined) {
        await ctx.reply("Skills are not available in this build.");
        return;
      }
      if (skills.length === 0) {
        await ctx.reply(
          action === "search" ? "No skill matches found." : "No published skills yet.",
        );
        return;
      }
      const lines = skills.map((skill) => {
        const lastUsed =
          skill.lastUsedAt === null
            ? "never"
            : new Date(skill.lastUsedAt).toISOString().slice(0, 16).replace("T", " ");
        return `• ${skill.name} — ${skill.description}\n  ${skill.executable ? "typed" : "prose"} · used ${String(skill.useCount)} · last ${lastUsed}`;
      });
      await sendChunked((chunk) => ctx.reply(chunk), lines.join("\n\n"));
      return;
    }

    if (action === "show") {
      const name = parts[0];
      if (!name || deps.runtime.showSkill === undefined) {
        await ctx.reply("Usage: /skill show <name>");
        return;
      }
      await sendChunked((chunk) => ctx.reply(chunk), await deps.runtime.showSkill(name));
      return;
    }

    if (action === "invoke") {
      if (!(await deps.requireOwner(ctx))) return;
      const name = parts.shift();
      if (!name || deps.runtime.invokeSkill === undefined) {
        await ctx.reply("Usage: /skill invoke <name> [JSON parameters]");
        return;
      }
      let parameters: Record<string, unknown> = {};
      if (parts.length > 0) {
        try {
          const parsed: unknown = JSON.parse(parts.join(" "));
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("parameters must be a JSON object");
          }
          parameters = parsed as Record<string, unknown>;
        } catch (error) {
          await ctx.reply(
            `Invalid skill parameters: ${error instanceof Error ? error.message : String(error)}`,
          );
          return;
        }
      }
      const result = await deps.runtime.invokeSkill(name, parameters);
      await sendChunked((chunk) => ctx.reply(chunk), result.text);
      return;
    }

    if (action === "drafts") {
      if (!(await deps.requireOwner(ctx))) return;
      const drafts = await deps.runtime.listSkillDrafts?.();
      if (drafts === undefined) {
        await ctx.reply("Skill drafts are not available in this build.");
        return;
      }
      await sendChunked(
        (chunk) => ctx.reply(chunk),
        drafts.length === 0
          ? "No staged skill drafts."
          : drafts
              .map(
                (draft) =>
                  `• ${draft.id} — ${String(draft.toolCount)} tools · ${new Date(draft.createdAt).toISOString()}`,
              )
              .join("\n"),
      );
      return;
    }

    if (action === "show-draft") {
      if (!(await deps.requireOwner(ctx))) return;
      const id = parts[0];
      if (!id || deps.runtime.showSkillDraft === undefined) {
        await ctx.reply("Usage: /skill show-draft <id>");
        return;
      }
      await sendChunked((chunk) => ctx.reply(chunk), deps.runtime.showSkillDraft(id));
      return;
    }

    if (action === "approve" || action === "reject") {
      if (!(await deps.requireOwner(ctx))) return;
      const id = parts[0];
      if (!id) {
        await ctx.reply(
          action === "approve" ? "Usage: /skill approve <id> [name]" : "Usage: /skill reject <id>",
        );
        return;
      }
      if (action === "approve") {
        if (deps.runtime.approveSkillDraft === undefined) {
          await ctx.reply("Skill approval is not available in this build.");
          return;
        }
        const approved = await deps.runtime.approveSkillDraft(id, parts[1]);
        await ctx.reply(`✅ Published skill "${approved.name}".`);
      } else {
        if (deps.runtime.rejectSkillDraft === undefined) {
          await ctx.reply("Skill rejection is not available in this build.");
          return;
        }
        const removed = await deps.runtime.rejectSkillDraft(id);
        await ctx.reply(removed ? `🗑️ Rejected draft "${id}".` : `Draft "${id}" not found.`);
      }
      return;
    }

    await ctx.reply(
      "Usage: /skill list | search <query> | show <name> | invoke <name> [JSON] | drafts | show-draft <id> | approve <id> [name] | reject <id>",
    );
  });
}
