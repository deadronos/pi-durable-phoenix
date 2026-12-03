import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type AgentConfig } from "@pi-phoenix/core";
import { createBackupSet } from "@pi-phoenix/backups";
import { MemoryManager } from "@pi-phoenix/memory/storage";
import { isWithinQuietHours, nextScheduleTimeMs, validateScheduleExpression } from "../src/cron.ts";
import { createPhoenixRuntime } from "../src/runtime.ts";

function makeTempConfig(rootDir: string): AgentConfig {
  const dataDir = join(rootDir, "data");
  const liveDir = join(rootDir, "slots", "blue");
  const stagingDir = join(rootDir, "slots", "green");
  const workspaceDir = join(rootDir, "workspace");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(liveDir, { recursive: true });
  mkdirSync(stagingDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  return {
    telegramBotToken: "",
    allowedTelegramUserId: 11111,
    provider: "faux",
    modelId: "faux-1",
    dataDir,
    liveDir,
    stagingDir,
    workspaceDir,
    slot: "blue",
    generation: 1,
    heartbeatIntervalMs: 500,
    headless: true,
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe("M2: Durable Cron, Heartbeat & FTS5 Memory", () => {
  it("parses cron schedules, intervals, and quiet hours accurately", () => {
    const base = new Date(2026, 10, 30, 8, 30, 0, 0).getTime(); // 08:30 local
    assert.equal(nextScheduleTimeMs("@every 15m", base), base + 15 * 60_000);

    const nextDaily = new Date(nextScheduleTimeMs("0 9 * * *", base));
    assert.equal(nextDaily.getHours(), 9);
    assert.equal(nextDaily.getMinutes(), 0);
    assert.equal(nextDaily.getDate(), 30);

    const nextQuarter = new Date(nextScheduleTimeMs("*/15 * * * *", base));
    assert.equal(nextQuarter.getHours(), 8);
    assert.equal(nextQuarter.getMinutes(), 45);

    assert.throws(() => validateScheduleExpression("not a cron"));
    assert.throws(() => validateScheduleExpression("99 * * * *"));

    // Overnight quiet hours 23 -> 7
    assert.equal(
      isWithinQuietHours(new Date(2026, 10, 30, 23, 30).getTime(), { startHour: 23, endHour: 7 }),
      true,
    );
    assert.equal(
      isWithinQuietHours(new Date(2026, 10, 30, 3, 15).getTime(), { startHour: 23, endHour: 7 }),
      true,
    );
    assert.equal(
      isWithinQuietHours(new Date(2026, 10, 30, 12, 0).getTime(), { startHour: 23, endHour: 7 }),
      false,
    );
  });

  it("indexes and searches MEMORY.md and daily notes with SQLite FTS5", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-m2-mem-"));
    try {
      const dataDir = join(dir, "data");
      const memoryDir = join(dir, "workspace", "memory");
      const longTermPath = join(dir, "workspace", "personas", "main", "MEMORY.md");
      mkdirSync(join(dir, "workspace", "personas", "main"), { recursive: true });

      const mem = new MemoryManager({
        dataDir,
        memoryDir,
        getLongTermMemoryPath: () => longTermPath,
      });

      const lt = mem.writeNote({
        target: "long_term",
        heading: "Architecture",
        content: "We use Blue/Green slots and SQLite WAL for crash-safe persistence.",
      });
      assert.equal(lt.relativePath, "MEMORY.md");

      const daily = mem.writeNote({
        target: "daily",
        content: "Installed ripgrep and configured OpenCode Go DeepSeek model.",
        date: new Date("2026-11-30T10:15:00Z"),
      });
      assert.equal(daily.relativePath, "memory/2026-11-30.md");

      const hits1 = mem.search("Blue Green persistence");
      assert.ok(hits1.length >= 1);
      assert.equal(hits1[0]?.path, "MEMORY.md");

      const hits2 = mem.search("DeepSeek ripgrep");
      assert.ok(hits2.length >= 1);
      assert.equal(hits2[0]?.path, "memory/2026-11-30.md");

      const readBack = mem.readNote("memory/2026-11-30.md", 1, 20);
      assert.match(readBack.text, /DeepSeek/);
      assert.deepEqual(mem.listFiles(), ["memory/2026-11-30.md", "MEMORY.md"]);

      // Verify backup coverage of memory.sqlite produced by @pi-phoenix/memory (#207).
      const backupsDir = join(dir, "backups");
      const set = createBackupSet(
        [{ label: "memory", path: mem.dbPath, kind: "sqlite" }],
        backupsDir,
      );
      const memoryBackup = set.files.find((file) => file.name.startsWith("memory-"));
      assert.ok(memoryBackup !== undefined, "backup set must include memory.sqlite");
      assert.ok(existsSync(memoryBackup.path));

      mem.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("executes durable cron jobs, delivers proactive alerts, and writes pre-compaction checkpoints", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-m2-cron-"));
    let runtime: Awaited<ReturnType<typeof createPhoenixRuntime>> | undefined;
    try {
      const cfg = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      const proactiveMessages: string[] = [];
      faux.setResponses([
        // Tool round for owner calling memory_write
        fauxAssistantMessage(
          fauxToolCall("memory_write", {
            content: "Owner prefers concise Telegram summaries.",
            target: "long_term",
          }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Saved your preference to MEMORY.md."),
        // Background cron job execution response
        fauxAssistantMessage("Disk space looks healthy (42% used)."),
        // Compaction summary response when root.compact() runs
        fauxAssistantMessage("Compacted conversation summary."),
      ]);

      runtime = await createPhoenixRuntime({
        config: cfg,
        models,
        onSwapRequested: () => undefined,
        onProactiveMessage: async (text) => {
          proactiveMessages.push(text);
        },
      });

      // 1. Test memory_write tool + search
      const memReply = await runtime.prompt("Remember that I prefer concise Telegram summaries.", {
        requestId: "tg:m2:1",
      });
      assert.equal(memReply, "Saved your preference to MEMORY.md.");
      assert.ok(runtime.memoryManager.search("concise Telegram").length >= 1);

      // 2. Schedule a durable cron job (@every 1s) and verify proactive delivery
      const job = await runtime.cronManager.addJob(
        { name: "Disk Check", schedule: "@every 1s", prompt: "Check disk space" },
        BACKGROUND_CONTEXT,
      );

      await waitFor(() => proactiveMessages.length >= 1);
      assert.match(proactiveMessages[0] ?? "", /Disk Check/);
      assert.match(proactiveMessages[0] ?? "", /42% used/);

      const removed = await runtime.cronManager.removeJob(job.id, BACKGROUND_CONTEXT);
      assert.equal(removed, true);

      // 3. Test pre-compaction memory flush hook (set keepRecentTokens=0 so compaction summarizes existing entries)
      runtime.configStore.update((prev) => ({
        ...prev,
        harness: {
          ...prev.harness,
          compaction: {
            ...prev.harness.compaction,
            keepRecentTokens: 0,
          },
        },
      }));
      await runtime.compact("Keep memory checkpoint", runtime.root.id);
      const files = runtime.memoryManager.listFiles();
      const dailyFile = files.find((f) => f.startsWith("memory/"));
      assert.ok(dailyFile !== undefined);
      const dailyAbs = join(runtime.memoryManager.memoryDir, dailyFile!.replace("memory/", ""));
      assert.equal(existsSync(dailyAbs), true);
      assert.match(readFileSync(dailyAbs, "utf8"), /Pre-Compaction Checkpoint/);
    } finally {
      await runtime?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks cron_* and memory_* tools for non-owner roles and suppresses HEARTBEAT_OK", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-m2-hb-"));
    let runtime: Awaited<ReturnType<typeof createPhoenixRuntime>> | undefined;
    try {
      const cfg = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      const proactiveMessages: string[] = [];
      const toolErrors: string[] = [];

      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("memory_search", { query: "secret" }), {
          stopReason: "toolUse",
        }),
        (ctx) => {
          const last = ctx.messages[ctx.messages.length - 1] as { content?: { text?: string }[] };
          toolErrors.push(last?.content?.[0]?.text ?? "");
          return fauxAssistantMessage("Memory access denied.");
        },
        // Heartbeat run replying HEARTBEAT_OK (must NOT be sent to Telegram)
        fauxAssistantMessage("HEARTBEAT_OK"),
      ]);

      runtime = await createPhoenixRuntime({
        config: cfg,
        models,
        onSwapRequested: () => undefined,
        onProactiveMessage: async (text) => {
          proactiveMessages.push(text);
        },
      });

      runtime.configStore.update((prev) => ({
        ...prev,
        roles: {
          ...prev.roles,
          users: { ...prev.roles.users, "44444": { role: "trusted" } },
        },
      }));

      const trustedAccess = runtime.resolveTelegramUser(44444);
      const trustedConv = await runtime.conversationForUser(trustedAccess);
      const reply = await runtime.prompt("Search owner memory", {
        conversationId: trustedConv.id,
        requestId: "tg:m2:trusted",
      });
      assert.equal(reply, "Memory access denied.");
      assert.match(toolErrors[0] ?? "", /requires role "owner"/);

      // Write an actionable item into HEARTBEAT.md and enable heartbeat
      const hbPath = join(cfg.workspaceDir!, "personas", "main", "HEARTBEAT.md");
      writeFileSync(hbPath, "# HEARTBEAT.md\n- Check pending PRs\n", "utf8");

      await runtime.cronManager.syncHeartbeatJob(
        { enabled: true, intervalMs: 5_000, deliverToTelegram: true },
        BACKGROUND_CONTEXT,
      );

      // Wait until heartbeat job records lastStatus === "skipped" (because reply was HEARTBEAT_OK)
      const rt = runtime;
      await waitFor(async () => {
        const jobs = await rt.cronManager.listJobs(BACKGROUND_CONTEXT);
        const hb = jobs.find((j) => j.id === "heartbeat");
        return hb?.lastRunAt !== undefined && hb.lastStatus === "skipped";
      }, 8_000);

      assert.equal(proactiveMessages.length, 0);
      await runtime.cronManager.removeJob("heartbeat", BACKGROUND_CONTEXT);
    } finally {
      await runtime?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
