import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentConfig, ThinkingLevel } from "@pi-phoenix/core";
import {
  createTelegramBridge,
  formatHelpText,
  formatStatusLines,
  TELEGRAM_COMMAND_GROUPS,
  type PhoenixChannelRuntime,
} from "../src/telegram.ts";
import type { TelegramDeliveryQueue } from "../src/delivery.ts";

const advertised = TELEGRAM_COMMAND_GROUPS.flatMap((group) => group.commands.map(([name]) => name));

const bridge = createTelegramBridge(
  {
    telegramBotToken: "123456:TEST-TOKEN",
    slot: "blue",
    generation: 42,
    stagingDir: "/app/runtime/slots/green",
    allowedTelegramUserId: 1,
  } as unknown as AgentConfig,
  {
    resolveTelegramUser: () => ({ allowed: true, role: "owner", userId: 1 }),
  } as unknown as PhoenixChannelRuntime,
  {} as unknown as TelegramDeliveryQueue,
  () => undefined,
);

describe("Telegram command table (#121)", () => {
  it("registers a handler for every advertised command", () => {
    const registered = new Set(bridge.registeredCommands());
    for (const name of advertised) {
      assert.ok(registered.has(name), `/${name} is advertised but has no handler`);
    }
  });

  it("advertises every registered command, so /help and the ☰ menu do not drift", () => {
    assert.deepEqual(bridge.registeredCommands(), [...advertised].toSorted());
  });

  it("registers /rebuild instead of dropping it silently", () => {
    assert.ok(advertised.includes("rebuild"));
    assert.ok(bridge.registeredCommands().includes("rebuild"));
    const help = formatHelpText();
    assert.match(help, /\/rebuild — .*approve it on the host/);
    // The command must not pretend the rebuild already happened.
    assert.doesNotMatch(help, /rebuild (now|the image)/i);
  });

  it("describes /config as the redacted config dump, not a digest with a json option", () => {
    const config = TELEGRAM_COMMAND_GROUPS.flatMap((group) => group.commands).find(
      ([name]) => name === "config",
    );
    assert.ok(config);
    assert.match(config[1], /secrets redacted/);
    assert.doesNotMatch(config[1], /json option|digest/i);
  });

  it("renders plain text: no raw *bold* or `code` without parse_mode", () => {
    const help = formatHelpText();
    assert.doesNotMatch(help, /[*`]/);
    for (const [name, description] of TELEGRAM_COMMAND_GROUPS.flatMap((g) => g.commands)) {
      assert.doesNotMatch(name, /[*`]/);
      assert.doesNotMatch(description, /[*`]/);
    }
  });
});

describe("shared /start + /status facts (#121)", () => {
  const base = {
    slot: "blue" as const,
    generation: 42,
    owner: true,
    pid: 1234,
    stagingDir: "/app/runtime/slots/green",
    model: "opencode-go/deepseek-v4.1-flash",
    compaction: "400k of 1M (reserve 600k)",
    toolExposure: {
      offered: ["bash", "read"],
      deferred: [],
      removed: ["exec"],
      codemode: true,
    },
    thinking: {
      requested: "high" as const,
      effective: "high" as const,
      supported: ["low", "high"] as ThinkingLevel[],
      clamped: false,
    },
    toolUsage: "Tool usage: 3 calls",
    backups: { enabled: true, sets: 2, newestAt: "2026-12-02T00:00:00.000Z", ageHours: 8 },
    hotZone: { installed: ["a.ts"], errors: [] },
  };

  it("renders the same facts /start used to show and /status used to omit", () => {
    const lines = formatStatusLines(base).join("\n");
    assert.match(lines, /Tools: 2 offered, 1 removed · code mode on/);
    assert.match(lines, /Thinking: high \(model supports low\/high\)/);
    assert.match(lines, /Compaction: 400k of 1M/);
    assert.match(lines, /Tool usage: 3 calls/);
    assert.match(lines, /Backups: 2 set\(s\), newest 8h ago/);
    assert.match(lines, /Staging: green/);
  });

  it("keeps owner-only facts out of a non-owner view", () => {
    const lines = formatStatusLines({ ...base, owner: false }).join("\n");
    assert.doesNotMatch(lines, /Staging:|PID:|Hot zone:|Backups:/);
    assert.match(lines, /Model: opencode-go/);
  });

  it("surfaces an invalid config instead of a silent warn", () => {
    const lines = formatStatusLines({
      ...base,
      configHealth: { ok: false, errors: ["model.contextWindow"], effective: "previous" },
    }).join("\n");
    assert.match(lines, /Config: ⚠️ INVALID \(keeping last valid values\)/);
    assert.match(lines, /model\.contextWindow/);
  });
});

it("keeps README's command list in step with the shared table", async () => {
  // README.md is hand-written markdown: without this, "the same table powers /help and README"
  // is a claim that decays the first time someone adds a command (#121 review).
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const readme = readFileSync(join(import.meta.dirname, "../../../README.md"), "utf8");
  const documented = readme
    .split("\n")
    .map((line) => /^\s*[-*] `\/([a-z]+)/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined)
    .toSorted();
  const table = TELEGRAM_COMMAND_GROUPS.flatMap((group) =>
    group.commands.map(([name]) => name),
  ).toSorted();
  assert.deepEqual(
    documented,
    table,
    "README.md must list every command in TELEGRAM_COMMAND_GROUPS",
  );
});
