import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
// `core/src/backups.ts` imports node builtins only, so the supervisor can use the *same* backup
// implementation as the agent instead of a second one that drifts (#92). It must never import
// anything that pulls in pi-durable — see the watchdog boundary note in architecture.md.
import {
  createBackupSet,
  listBackupSets,
  pruneBackupSets,
  type BackupSource,
} from "../../core/src/backups.ts";

export interface WatchdogAuditEvent {
  timestamp: string;
  type: "boot" | "swap" | "rollback" | "backup" | "approval" | "error";
  slot?: string;
  generation?: number;
  summary: string;
  details?: Record<string, unknown>;
}

export interface WatchdogBackupEntry {
  /** The set's `agent-<stamp>.sqlite` file, which identifies the set. */
  name: string;
  path: string;
  /** Whole set, not just that one file. */
  sizeBytes: number;
  createdAt: string;
  /** How many files the set contains (agent/memory/telegram/config). */
  files?: number;
}

/** Only single-file names may be downloaded; sets are downloaded per file, by name. */
const SAFE_BACKUP_NAME = /^[a-zA-Z0-9._-]+\.sqlite$/;

export function getAuditLogPath(dataDir: string): string {
  return join(dataDir, "deploy-history.jsonl");
}

export function getBackupsDir(runtimeDir: string): string {
  return join(runtimeDir, "backups");
}

export function appendWatchdogAudit(dataDir: string, event: WatchdogAuditEvent): void {
  try {
    mkdirSync(dataDir, { recursive: true });
    appendFileSync(getAuditLogPath(dataDir), `${JSON.stringify(event)}\n`, "utf8");
  } catch {
    // Audit logging must never crash the watchdog supervisor
  }
}

export function readWatchdogAudit(dataDir: string, limit = 50): WatchdogAuditEvent[] {
  const path = getAuditLogPath(dataDir);
  if (!existsSync(path)) {
    return [];
  }
  try {
    const lines = readFileSync(path, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const slice = lines.slice(-Math.max(1, limit));
    const events: WatchdogAuditEvent[] = [];
    for (const line of slice) {
      try {
        events.push(JSON.parse(line) as WatchdogAuditEvent);
      } catch {
        // Skip malformed lines
      }
    }
    return events.toReversed();
  } catch {
    return [];
  }
}

export function resolveBackupDownloadPath(
  runtimeDir: string,
  requestedName: string,
): string | undefined {
  const clean = basename(requestedName);
  if (clean !== requestedName || !SAFE_BACKUP_NAME.test(clean)) {
    return undefined;
  }
  const fullPath = join(getBackupsDir(runtimeDir), clean);
  if (!existsSync(fullPath)) {
    return undefined;
  }
  return fullPath;
}

/**
 * Create a backup **set** from the dashboard — the same four sources and the same retention rules the
 * agent uses. The previous implementation snapshotted only `agent.sqlite` and then pruned by file
 * count, so it could delete individual members of a coherent set (and it never ran
 * `PRAGMA integrity_check`).
 */
export function createWatchdogSqliteBackup(
  dataDir: string,
  runtimeDir: string,
  retainCount = 7,
): WatchdogBackupEntry {
  const backupsDir = getBackupsDir(runtimeDir);
  const sources: BackupSource[] = [
    { label: "agent", path: join(dataDir, "agent.sqlite"), kind: "sqlite" },
    { label: "memory", path: join(dataDir, "memory.sqlite"), kind: "sqlite" },
    { label: "telegram", path: join(dataDir, "telegram.sqlite"), kind: "sqlite" },
    { label: "config", path: join(dataDir, "phoenix.config.json"), kind: "file" },
  ];
  if (!existsSync(sources[0]!.path)) {
    throw new Error("agent.sqlite does not exist yet.");
  }

  const set = createBackupSet(sources, backupsDir);
  pruneBackupSets(backupsDir, retainCount);
  const totalBytes = set.files.reduce((sum, file) => sum + file.sizeBytes, 0);

  appendWatchdogAudit(dataDir, {
    timestamp: new Date().toISOString(),
    type: "backup",
    summary: `Created backup set ${set.stamp}: ${String(set.files.length)} file(s), ${Math.round(totalBytes / 1024)} KiB (dashboard)`,
    details: { stamp: set.stamp, files: set.files.map((file) => file.name), totalBytes },
  });

  const primary = set.files.find((file) => file.name.startsWith("agent-")) ?? set.files[0];
  if (primary === undefined) {
    throw new Error("Backup set contained no files.");
  }
  return {
    name: primary.name,
    path: primary.path,
    sizeBytes: primary.sizeBytes,
    createdAt: primary.createdAt,
  };
}

/** Backup **sets** (one row per stamp), not individual files — so the dashboard cannot show a set as
 * several unrelated backups or imply that deleting one file is safe. */
export function listWatchdogBackups(runtimeDir: string): WatchdogBackupEntry[] {
  return listBackupSets(getBackupsDir(runtimeDir)).flatMap((set) => {
    const primary = set.files.find((file) => file.name.startsWith("agent-")) ?? set.files[0];
    if (primary === undefined) return [];
    return [
      {
        name: primary.name,
        path: primary.path,
        sizeBytes: set.files.reduce((sum, file) => sum + file.sizeBytes, 0),
        createdAt: set.createdAt,
        files: set.files.length,
      },
    ];
  });
}
