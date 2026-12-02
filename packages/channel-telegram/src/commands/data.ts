import { sanitizePersonaName, type UserRole } from "@pi-phoenix/core";
import { formatConfigSnapshot } from "../format/config-snapshot.ts";
import { sendChunked } from "../send.ts";
import type { CommandDeps } from "./context.ts";

/** `/config`, `/roles`, `/allow`, `/revoke`, `/persona` and `/backup`: config and data commands. */
export function registerConfig(deps: CommandDeps): void {
  deps.command("config", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
    await sendChunked(
      (chunk) => ctx.reply(chunk),
      `Current phoenix.config.json:\n${formatConfigSnapshot(deps.runtime.configStore.get())}`,
    );
  });
}

export function registerRoles(deps: CommandDeps): void {
  deps.command("roles", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
    const behavior = deps.runtime.configStore.get();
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
}

export function registerAllow(deps: CommandDeps): void {
  deps.command("allow", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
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
    const result = deps.runtime.configStore.update((prev) => ({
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
      await deps.replyRedacted(ctx, `Failed to update role: ${result.errors.join("; ")}`);
      return;
    }
    await ctx.reply(`✅ User ${targetId} is now "${role}".`);
  });
}

export function registerRevoke(deps: CommandDeps): void {
  deps.command("revoke", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
    const targetId = (ctx.match ?? "").trim();
    if (!targetId || !/^\d+$/.test(targetId)) {
      await ctx.reply("Usage: /revoke <telegram_user_id>");
      return;
    }
    if (Number.parseInt(targetId, 10) === deps.config.allowedTelegramUserId) {
      await ctx.reply("⛔ Cannot revoke the primary owner from ALLOWED_TELEGRAM_USER_ID.");
      return;
    }
    const result = deps.runtime.configStore.update((prev) => {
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
      await deps.replyRedacted(ctx, `Failed to revoke user: ${result.errors.join("; ")}`);
      return;
    }
    await ctx.reply(`✅ Revoked access for user ${targetId}.`);
  });
}

export function registerPersona(deps: CommandDeps): void {
  deps.command("persona", async (ctx) => {
    const access = ctx.phoenixAccess!;
    const conv = await deps.runtime.conversationForUser(access);
    const arg = (ctx.match ?? "").trim();

    if (!arg) {
      const active = await deps.runtime.getConversationPersona(conv.id);
      const all = deps.runtime.personaManager.listPersonas();
      await ctx.reply(
        `Active persona: ${active}\nAvailable personas: ${all.join(", ")}\nSwitch with /persona <name>`,
      );
      return;
    }

    const targetName = sanitizePersonaName(arg);
    const exists = deps.runtime.personaManager.personaExists(targetName);
    if (!exists && access.role !== "owner") {
      await ctx.reply(
        `⛔ Persona "${targetName}" does not exist. Only an owner can create new personas.`,
      );
      return;
    }

    const assigned = await deps.runtime.setConversationPersona(conv.id, targetName);
    await ctx.reply(
      exists
        ? `✅ Switched persona to "${assigned}".`
        : `✅ Created & switched to new persona "${assigned}" at ${deps.runtime.personaManager.getPersonasDir()}/${assigned}/`,
    );
  });
}

export function registerBackup(deps: CommandDeps): void {
  deps.command("backup", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
    const arg = (ctx.match ?? "").trim().toLowerCase();
    if (arg === "now" || arg === "create") {
      if (!deps.runtime.createBackup) {
        await ctx.reply("SQLite backup is not available.");
        return;
      }
      try {
        const entry = await deps.runtime.createBackup();
        await ctx.reply(
          `✅ Created SQLite backup: ${entry.name} (${Math.round(entry.sizeBytes / 1024)} KiB)`,
        );
      } catch (err) {
        await deps.replyRedacted(
          ctx,
          `❌ Backup failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    const backups = deps.runtime.listBackups?.() ?? [];
    if (backups.length === 0) {
      await ctx.reply("No SQLite backups yet.\nCreate one now with: /backup now");
      return;
    }
    const lines = [
      "💾 SQLite Backups:",
      ...backups.slice(0, 10).map((b) => `• ${b.name} (${Math.round(b.sizeBytes / 1024)} KiB)`),
      "",
      "Create a snapshot now with: /backup now",
    ];
    await sendChunked((chunk) => ctx.reply(chunk), lines.join("\n"));
  });
}
