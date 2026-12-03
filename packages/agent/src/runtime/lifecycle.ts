import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { Harness, TaskId } from "@earendil-works/pi-durable";
import {
  type HeartbeatPayload,
  readJsonIfExists,
  type RebuildResult,
  removeFileIfExists,
  type RollbackNotice,
  type SwapSuccessNotice,
  type WakeupNotice,
  writeJsonAtomic,
} from "@pi-phoenix/core";
import type { ApprovalManager } from "../approvals.ts";
import { type BootNotice, type createBootNoticeTask, importBootNotice } from "../boot-notices.ts";
import type { createBudgetGuard } from "../budget/guard.ts";
import type { CronManager } from "../cron.ts";
import type { createExecutionEnvironments } from "../execution-env.ts";
import type { McpManager } from "../mcp.ts";
import type { MemoryManager } from "@pi-phoenix/memory/storage";
import { guardedStep } from "../process-guard.ts";
import type { PhoenixRuntime } from "../runtime.ts";
import type { SessionManager } from "../sessions.ts";
import type { createBackup } from "./backup.ts";

/**
 * Process lifecycle: the heartbeat file, the 60 s maintenance tick (budget guard, scheduled backup,
 * usage snapshot, tool-usage flush), the boot-notice import and an ordered close (#122 criterion 3).
 * Moved verbatim out of the factory; every timer and the notice dedupe markers stay in this closure.
 */
export function createLifecycle(deps: {
  config: PhoenixRuntime["config"];
  ipc: ReturnType<typeof import("@pi-phoenix/core").getIpcPaths>;
  harness: Harness;
  now?: (() => number) | undefined;
  budgetGuard: ReturnType<typeof createBudgetGuard>;
  backup: ReturnType<typeof createBackup>;
  flushToolUsage: () => Promise<void>;
  writeUsageSnapshot: () => Promise<void>;
  approvalManager: ApprovalManager;
  mcpManager: McpManager;
  execution: ReturnType<typeof createExecutionEnvironments>;
  codemodeSandbox: CodemodeSandbox | undefined;
  memoryManager: MemoryManager;
  sessionManager: SessionManager;
  bootNoticeTask: ReturnType<typeof createBootNoticeTask>;
  cronManager: CronManager;
}): Pick<PhoenixRuntime, "startHeartbeat" | "stopHeartbeat" | "handlePostBootNotices" | "close"> {
  const { config, ipc, harness, budgetGuard, backup } = deps;
  const { flushToolUsage, writeUsageSnapshot, approvalManager, mcpManager, execution } = deps;
  const { codemodeSandbox, memoryManager, sessionManager, bootNoticeTask, now } = deps;

  let heartbeatTimer: NodeJS.Timeout | undefined;
  let backupTimer: NodeJS.Timeout | undefined;
  let supervisorTimer: NodeJS.Timeout | undefined;

  const writeHeartbeat = () => {
    const payload: HeartbeatPayload = {
      pid: process.pid,
      slot: config.slot,
      generation: config.generation,
      ts: Date.now(),
      status: "ready",
    };
    writeJsonAtomic(ipc.heartbeatPath, payload);
  };

  const stopHeartbeat = () => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    if (backupTimer !== undefined) {
      clearInterval(backupTimer);
      backupTimer = undefined;
    }
    if (supervisorTimer !== undefined) {
      clearInterval(supervisorTimer);
      supervisorTimer = undefined;
    }
  };

  return {
    startHeartbeat() {
      writeHeartbeat();
      void writeUsageSnapshot();
      stopHeartbeat();
      heartbeatTimer = setInterval(writeHeartbeat, config.heartbeatIntervalMs);
      backupTimer = setInterval(() => {
        void budgetGuard.ensure().catch((err: unknown) => {
          console.error("[pi-phoenix] Budget guard startup failed:", err);
        });
        void backup.maybeRunScheduled().catch((err: unknown) => {
          console.error("[pi-phoenix] Scheduled SQLite backup failed:", err);
        });
        void writeUsageSnapshot();
        void flushToolUsage().catch(() => undefined);
      }, 60_000);
      backupTimer.unref();
      // #126: a map scan per interval that writes only when it acts. The interval is read at boot
      // (the thresholds T1/T2 are hot-reloaded on every tick); the loop is deliberately not a durable
      // task because a task phase cannot commit, and every supervisor action is a commit.
      const supervisor = sessionManager.supervisorSettings();
      if (supervisor.enabled) {
        supervisorTimer = setInterval(() => {
          void sessionManager.supervisorTick().catch((error: unknown) => {
            console.error("[pi-phoenix] Session supervisor tick failed:", error);
          });
        }, supervisor.intervalMs);
        supervisorTimer.unref();
      }
    },

    stopHeartbeat,

    async handlePostBootNotices() {
      const tasks: TaskId[] = [];
      const ingest = async (path: string, notice: BootNotice, matches: () => boolean) => {
        const id = await importBootNotice(harness, bootNoticeTask, notice);
        if (matches()) removeFileIfExists(path);
        if (id !== undefined) tasks.push(id);
      };

      const rollback = readJsonIfExists<RollbackNotice>(ipc.rollbackNoticePath);
      if (rollback !== undefined) {
        const crashTail = existsSync(rollback.crashLogPath)
          ? readFileSync(rollback.crashLogPath, "utf8").slice(-3_000)
          : "(no crash log captured)";
        await ingest(
          ipc.rollbackNoticePath,
          {
            id: `rollback:${rollback.rolledBackAt}`,
            message: `⚠️ Rollback triggered: slot "${rollback.failedSlot}" (gen ${rollback.failedGeneration}) failed to boot. Restored slot: "${rollback.restoredSlot}". Reason: ${rollback.reason}`,
            prompt: [
              `[SYSTEM ROLLBACK NOTICE] Slot "${rollback.failedSlot}" (generation ${rollback.failedGeneration}) failed; the Watchdog restored "${rollback.restoredSlot}".`,
              `Reason: ${rollback.reason}`,
              "Captured crash log:",
              crashTail,
              "Summarize what went wrong and whether you can fix it in the staging slot.",
            ].join("\n"),
          },
          () =>
            readJsonIfExists<RollbackNotice>(ipc.rollbackNoticePath)?.rolledBackAt ===
            rollback.rolledBackAt,
        );
      }

      // A crash restart used to be invisible: post-boot notices covered rollback, swap, rebuild and
      // wake-ups, but not "I died and came back" — so a 3 a.m. crash loop sent zero messages (#93).
      // The watchdog writes last-crash.log on every crash; announce it once, deduped by mtime.
      if (rollback === undefined && existsSync(ipc.lastCrashLogPath)) {
        const crashStat = statSync(ipc.lastCrashLogPath);
        const crashMarkPath = join(config.dataDir, "last-crash-announced.json");
        const announced = readJsonIfExists<{ mtimeMs: number }>(crashMarkPath);
        if (announced?.mtimeMs !== crashStat.mtimeMs) {
          const firstLine =
            readFileSync(ipc.lastCrashLogPath, "utf8")
              .split("\n")
              .map((line) => line.trim())
              .find((line) => line !== "") ?? "(no crash log content)";
          const id = `crash:${String(crashStat.mtimeMs)}`;
          await ingest(
            crashMarkPath,
            {
              id,
              message: `♻️ Restarted after a crash (gen ${config.generation}): ${firstLine}`,
            },
            () => true,
          );
          writeJsonAtomic(crashMarkPath, { mtimeMs: crashStat.mtimeMs, announcedAt: Date.now() });
        }
      }

      const swap = readJsonIfExists<SwapSuccessNotice>(ipc.swapSuccessNoticePath);
      if (swap !== undefined) {
        await ingest(
          ipc.swapSuccessNoticePath,
          {
            id: `swap:${swap.generation}:${swap.swappedAt}`,
            message: `✅ Phoenix switched cleanly to slot "${swap.slot}" (gen ${swap.generation}): ${swap.reason}`,
          },
          () =>
            readJsonIfExists<SwapSuccessNotice>(ipc.swapSuccessNoticePath)?.swappedAt ===
            swap.swappedAt,
        );
      }

      const brokerDir = config.brokerDir ?? resolve(config.dataDir, "../broker");
      const rebuildPath = join(brokerDir, "rebuild-result.json");
      const rebuild = readJsonIfExists<RebuildResult>(rebuildPath);
      if (rebuild !== undefined) {
        const icon = rebuild.status === "succeeded" ? "✅" : "⚠️";
        await ingest(
          rebuildPath,
          {
            id: `rebuild:${rebuild.id}:${rebuild.completedAt}`,
            message: `${icon} Host container rebuild (${rebuild.status}) for ref "${rebuild.ref}"${rebuild.resolvedSha ? ` @ ${rebuild.resolvedSha.slice(0, 8)}` : ""}: ${rebuild.summary}`,
          },
          () => readJsonIfExists<RebuildResult>(rebuildPath)?.id === rebuild.id,
        );
      }

      const wakeup = readJsonIfExists<WakeupNotice>(ipc.wakeupNoticePath);
      if (wakeup !== undefined) {
        const delayMs = Math.min(Math.max(wakeup.delaySeconds ?? 0, 0), 3_600) * 1_000;
        await ingest(
          ipc.wakeupNoticePath,
          {
            id: `wakeup:${wakeup.requestedAt}`,
            dueAt: (now?.() ?? Date.now()) + delayMs,
            message: `⏰ Wake-up (${wakeup.reason ?? "queued wake-up"}) from ${wakeup.requestedBy ?? "unknown"}: running the queued turn.`,
            prompt: wakeup.prompt,
          },
          () =>
            readJsonIfExists<WakeupNotice>(ipc.wakeupNoticePath)?.requestedAt ===
            wakeup.requestedAt,
        );
      }

      await Promise.all(tasks.map((id) => harness.waitForTask(id, BACKGROUND_CONTEXT)));
    },

    async close() {
      stopHeartbeat();
      // #113: the pending counters are the only record of this process's calls — flush before the
      // harness closes, and let one failing subsystem close the others anyway.
      await guardedStep("flushToolUsage", () => flushToolUsage());
      await guardedStep("approvalManager.stop", () => approvalManager.stop());
      await guardedStep("mcpManager.close", () => mcpManager.close());
      await guardedStep("harness.close", async () => {
        try {
          await harness.close(BACKGROUND_CONTEXT);
        } finally {
          execution.close();
        }
      });
      await guardedStep("codemodeSandbox.close", () => codemodeSandbox?.close());
      await guardedStep("memoryManager.close", () => memoryManager.close());
    },
  };
}
