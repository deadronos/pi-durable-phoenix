/**
 * The single command table (#121): `/help` and the ☰ menu (`setMyCommands`) are generated from this
 * list, and `README.md` is kept in step by a test that parses its command table and compares it with
 * this one — README is hand-written markdown, so "derives from" needed something that fails when it
 * stops being true.
 */
export const TELEGRAM_COMMAND_GROUPS: ReadonlyArray<{
  title: string;
  commands: ReadonlyArray<[string, string]>;
}> = [
  {
    title: "Everyday",
    commands: [
      ["start", "greeting, slot, model and health at a glance"],
      ["status", "slot, staging, model, config health, tools, backups"],
      ["help", "this list"],
      ["compact", "compact the conversation context"],
      ["reset", "start a fresh conversation (optional handoff text)"],
      ["steer", "inject a steering message into the active run"],
      ["abort", "stop the active run"],
      ["usage", "token usage and cost so far"],
    ],
  },
  {
    title: "Deploy",
    commands: [
      ["deploy", "drift between live slot, image and origin/main"],
      ["rebuild", "queue a host rebuild; you approve it on the host"],
    ],
  },
  {
    title: "Data & config",
    commands: [
      ["backup", "list backup sets, or /backup now to create one"],
      ["config", "current phoenix.config.json with secrets redacted"],
      ["roles", "list user roles"],
      ["allow", "grant or update a user role"],
      ["revoke", "revoke a user's access"],
      ["persona", "list or switch the conversation persona"],
    ],
  },
  {
    title: "Sessions & memory",
    commands: [
      ["agents", "subagent sessions, staging lease and retention"],
      ["agent", "message a running subagent session"],
      ["resume", "resume an interrupted or turn-limited subagent"],
      ["memory", "list or search long-term memory"],
      ["skill", "list, search, show or invoke reusable skills"],
    ],
  },
  {
    title: "Integrations",
    commands: [
      ["plugins", "list or hot-reload workspace plugins"],
      ["mcp", "inspect or reconnect MCP servers"],
      ["cron", "manage durable recurring jobs"],
      ["heartbeat", "toggle or inspect proactive checks"],
    ],
  },
];

/** Plain text on purpose: no `parse_mode`, so agent/tool text can never be read as markup. */
export function formatHelpText(
  groups: typeof TELEGRAM_COMMAND_GROUPS = TELEGRAM_COMMAND_GROUPS,
): string {
  const lines = ["Commands (anything else, just talk to me):"];
  for (const group of groups) {
    lines.push("", group.title);
    for (const [name, description] of group.commands) {
      lines.push(`/${name} — ${description}`);
    }
  }
  lines.push("", "Tip: the ☰ menu on your phone has all of them.");
  return lines.join("\n");
}
