import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AgentConfig, PhoenixConfigStore } from "@pi-phoenix/core";
import { appendAuditEvent } from "@pi-phoenix/core";
import type { BackupEntry, BackupSource } from "@pi-phoenix/backups";
import { createBackupSetAsync, listBackups, listBackupSets } from "@pi-phoenix/backups";
import type { PhoenixRuntime } from "../runtime.ts";

/**
 * SQLite backup sets (#57): one coherent stamp across `agent.sqlite` plus the memory, Telegram and
 * config files it is written against, created in a worker thread (#116) and scheduled from the
 * heartbeat tick. Moved verbatim out of the factory (#122 criterion 3).
 */
export function createBackup(
  config: AgentConfig,
  configStore: PhoenixConfigStore,
  ipc: { sqlitePath: string },
  backupsDir: string,
): {
  api: Pick<PhoenixRuntime, "createBackup" | "backupStatus" | "listBackups">;
  /** The 60 s tick calls this; it only acts when the interval has elapsed. */
  maybeRunScheduled: () => Promise<void>;
} {
  const auditPath = join(config.dataDir, "deploy-history.jsonl");

  const backupSources = (): BackupSource[] => [
    { label: "agent", path: ipc.sqlitePath, kind: "sqlite" },
    { label: "memory", path: join(config.dataDir, "memory.sqlite"), kind: "sqlite" },
    { label: "telegram", path: join(config.dataDir, "telegram.sqlite"), kind: "sqlite" },
    { label: "config", path: join(config.dataDir, "phoenix.config.json"), kind: "file" },
  ];

  const createBackupNow = async (): Promise<BackupEntry> => {
    const behavior = configStore.get();
    // #116: the copy, its `PRAGMA integrity_check` and retention all run in a worker thread. On this
    // instance `agent.sqlite` is ~43 MB, so the synchronous version blocked timers, the heartbeat
    // and every HTTP handler for the duration of a VACUUM INTO plus an integrity check.
    const { set } = await createBackupSetAsync(backupSources(), backupsDir, {
      retainCount: behavior.backups.retainCount,
    });
    const totalBytes = set.files.reduce((sum, file) => sum + file.sizeBytes, 0);
    appendAuditEvent(auditPath, {
      timestamp: new Date().toISOString(),
      type: "backup",
      slot: config.slot,
      generation: config.generation,
      summary: `Created backup set ${set.stamp}: ${String(set.files.length)} file(s), ${Math.round(totalBytes / 1024)} KiB`,
      details: { stamp: set.stamp, files: set.files.map((file) => file.name), totalBytes },
    });
    const primary = set.files.find((file) => file.name.startsWith("agent-")) ?? set.files[0];
    if (primary === undefined) {
      throw new Error("Backup set contained no files.");
    }
    return primary;
  };

  // A copy set can take longer than the 60 s tick, and the gate below reads the sets *on disk* — a
  // set only appears there when the worker has finished (#116). Without this flag a slow volume
  // starts a second worker under a new stamp: two concurrent `VACUUM INTO`s and two retention passes.
  let backupInFlight = false;

  const maybeRunScheduledBackup = async (): Promise<void> => {
    if (backupInFlight) return;
    // Section defaults are merged at config load (#57), so `enabled` is present and defaults to true.
    const cfg = configStore.get().backups;
    if (!cfg.enabled || !existsSync(ipc.sqlitePath)) {
      return;
    }
    const existing = listBackupSets(backupsDir);
    const intervalMs = cfg.intervalHours * 3_600_000;
    const latestMs = existing[0] ? Date.parse(existing[0].createdAt) : 0;
    if (Date.now() - latestMs >= intervalMs) {
      backupInFlight = true;
      try {
        await createBackupNow();
      } finally {
        backupInFlight = false;
      }
    }
  };

  return {
    maybeRunScheduled: maybeRunScheduledBackup,
    api: {
      createBackup: createBackupNow,

      backupStatus() {
        const sets = listBackupSets(backupsDir);
        const newest = sets[0];
        const enabled = configStore.get().backups.enabled;
        if (newest === undefined) {
          return { sets: 0, newestAt: null, ageHours: null, enabled };
        }
        const ageHours =
          Math.round(((Date.now() - Date.parse(newest.createdAt)) / 3_600_000) * 10) / 10;
        return { sets: sets.length, newestAt: newest.createdAt, ageHours, enabled };
      },

      listBackups() {
        return listBackups(backupsDir);
      },
    },
  };
}
