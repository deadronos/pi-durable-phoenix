import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentConfig } from "@pi-phoenix/core";
import {
  createTelegramBridge,
  formatConfigSnapshot,
  formatHelpText,
  formatSessionBlocks,
  formatStatusLines,
  splitTelegramMessage,
  TELEGRAM_COMMAND_GROUPS,
  type PhoenixChannelRuntime,
  type SessionSummaryPayload,
  type StatusSnapshot,
} from "../src/telegram.ts";

/**
 * The Telegram bridge was split into `bridge.ts`, `commands/*`, `format/*`, `send.ts` and
 * `command-table.ts` (#122 criterion 3). This fixture was generated from the *unmodified*
 * 1,681-line file before the first edit, so it records what the owner and Telegram actually see:
 *
 * - every command name + description, in `/help` order (the ☰ menu and README derive from it),
 * - the rendered `/help` text (a reworded description changes what the owner reads),
 * - every `Usage:` line (the argument grammar, which lives in handler bodies),
 * - the `/status`, `/agents` and `/config` renderings for fixed inputs,
 * - the approval keyboard's callback-data prefixes (`ap:<id>:y|n`).
 *
 * A split that moves a string or reorders an output fails here and names the offending piece.
 */
const fixturePath = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "telegram-surface.json",
);
const srcDir = join(dirname(fileURLToPath(import.meta.url)), "../src");

interface SurfaceFixture {
  commandGroups: { title: string; commands: [string, string][] }[];
  helpText: string;
  registeredCommands: string[];
  usageStrings: string[];
  statusLines: string[];
  sessionBlocks: string[];
  configSnapshot: string;
  chunking: number[];
  approvalCallback: {
    chat_id: number;
    text: string;
    reply_markup: { inline_keyboard: { text: string; callback_data: string }[][] };
  }[];
}

const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as SurfaceFixture;

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...sourceFiles(full));
    else if (entry.endsWith(".ts")) files.push(full);
  }
  return files;
}

/** The reply texts that state a command's argument grammar. */
function usageStrings(): string[] {
  const found = new Set<string>();
  for (const file of sourceFiles(srcDir)) {
    for (const match of readFileSync(file, "utf8").matchAll(/Usage:\s*(?:\\n\s*)?\/[^"`\\\n]*/g)) {
      found.add(match[0].replace(/\\n/g, " | ").replace(/\s+/g, " ").trim());
    }
  }
  return [...found].toSorted();
}

/** The approval prompt embeds a live countdown; pin the shape, not the second it lands on. */
function withoutCountdown(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value).replace(/Expires in ~\d+s/g, "Expires in ~Ns"));
}

const sessions: SessionSummaryPayload[] = [
  {
    key: "agent:main:subagent-worker",
    state: "running",
    phase: "awaiting-run",
    kind: "subagent",
    title: "Worker",
    model: { provider: "opencode-go", modelId: "deepseek-v4.1-flash" },
    updatedAt: 2_000_000,
    lastSummary: "did a thing",
    lastError: null,
    turns: 4,
    usedTokens: 12_300,
    costUsd: 0.0123,
    readOnly: true,
    lastActivityAt: 1_980_000,
    inFlightTools: 1,
    nudges: 1,
    liveRun: false,
  },
  {
    key: "agent:main:subagent-paused",
    state: "failed",
    phase: null,
    kind: "subagent",
    title: "Paused",
    model: null,
    updatedAt: 1_000_000,
    lastSummary: null,
    lastError: "turn cap",
    continuable: true,
  },
  {
    key: "agent:main:subagent-stopped",
    state: "interrupted",
    phase: "retiring",
    kind: "subagent",
    title: "Stopped",
    model: { provider: "p", modelId: "m" },
    updatedAt: 1_500_000,
    lastSummary: null,
    lastError: null,
    continuable: true,
  },
];

const statusSnapshot: StatusSnapshot = {
  slot: "blue",
  generation: 49,
  owner: true,
  pid: 4242,
  stagingDir: "/app/runtime/slots/green",
  model: "opencode-go/deepseek-v4.1-flash",
  compaction: "400k of 1M (reserve 600k)",
  configHealth: {
    ok: false,
    errors: ["bad field", "another"],
    effective: "previous",
  },
  hotZone: { installed: ["a.ts"], errors: [] },
  providerAuth: {
    configured: true,
    source: "env",
    fingerprint: "abcd1234",
    checked: ["OPENCODE_API_KEY", "own/auth.json"],
    warnings: [],
    warningDetails: [],
    disagreement: null,
    resolvedAt: "2026-12-02T00:00:00Z",
  },
  toolExposure: { offered: ["a", "b"], deferred: ["c"], removed: [], codemode: true },
  thinking: { requested: "high", effective: "high", supported: ["off", "high"], clamped: false },
  toolUsage: "Tools used: bash x3",
  decisionModel: "kev/deepseek",
  interruptedSessions: 2,
  backups: { enabled: true, sets: 3, newestAt: "2026-12-02T00:00:00Z", ageHours: 5 },
};

function makeBridge() {
  return createTelegramBridge(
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
    {} as never,
    () => undefined,
  );
}

describe("Telegram command surface (#122)", () => {
  it("keeps every command name and description, in the same /help order", () => {
    const live = TELEGRAM_COMMAND_GROUPS.map((group) => ({
      title: group.title,
      commands: group.commands.map(([name, description]) => [name, description]),
    }));
    assert.deepEqual(live, fixture.commandGroups);
  });

  it("renders the same /help text", () => {
    assert.deepEqual(formatHelpText().split("\n"), fixture.helpText.split("\n"));
  });

  it("registers the same commands", () => {
    assert.deepEqual(makeBridge().registeredCommands(), fixture.registeredCommands);
  });

  it("keeps every Usage: line, so the argument grammar is unchanged", () => {
    assert.deepEqual(usageStrings(), fixture.usageStrings);
  });

  it("renders /status identically for a fixed snapshot", () => {
    assert.deepEqual(formatStatusLines(statusSnapshot), fixture.statusLines);
  });

  it("renders /agents identically for fixed sessions", () => {
    assert.deepEqual(formatSessionBlocks(sessions, 2_000_000), fixture.sessionBlocks);
  });

  it("renders /config identically", () => {
    assert.equal(
      formatConfigSnapshot({ desktop: { vnc: { password: "short" } }, a: 1 }),
      fixture.configSnapshot,
    );
  });

  it("chunks long messages at the same boundaries", () => {
    assert.deepEqual(
      splitTelegramMessage("x".repeat(9_000)).map((chunk) => chunk.length),
      fixture.chunking,
    );
  });

  it("keeps the approval keyboard's callback-data prefixes", async () => {
    const bridge = makeBridge();
    const sent: unknown[] = [];
    bridge.bot.api.config.use(((_prev: unknown, _method: string, payload: unknown) => {
      sent.push(payload);
      return Promise.resolve({ ok: true, result: { message_id: 1 } });
    }) as never);
    await bridge.sendApprovalPrompt({
      requestId: "abc123",
      toolName: "bash",
      summary: "rm -rf /tmp/x",
      expiresAt: Date.now() + 120_000,
    });
    assert.deepEqual(withoutCountdown(sent), withoutCountdown(fixture.approvalCallback));
  });
});
