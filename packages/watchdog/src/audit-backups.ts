import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface WatchdogAuditEvent {
  timestamp: string;
  type: "boot" | "swap" | "rollback" | "backup" | "approval" | "error";
  slot?: string;
  generation?: number;
  summary: string;
  details?: Record<string, unknown>;
}

export interface WatchdogBackupEntry {
  name: string;
  path: string;
  sizeBytes: number;
  createdAt: string;
}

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

export function listWatchdogBackups(runtimeDir: string): WatchdogBackupEntry[] {
  const dir = getBackupsDir(runtimeDir);
  if (!existsSync(dir)) {
    return [];
  }
  const entries: WatchdogBackupEntry[] = [];
  for (const name of readdirSync(dir)) {
    if (!SAFE_BACKUP_NAME.test(name)) continue;
    const fullPath = join(dir, name);
    try {
      const stat = statSync(fullPath);
      if (!stat.isFile()) continue;
      entries.push({
        name,
        path: fullPath,
        sizeBytes: stat.size,
        createdAt: new Date(stat.mtimeMs).toISOString(),
      });
    } catch {
      // Ignore concurrent deletion
    }
  }
  entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return entries;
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

export function createWatchdogSqliteBackup(
  dataDir: string,
  runtimeDir: string,
  retainCount = 7,
): WatchdogBackupEntry {
  const sourceDbPath = join(dataDir, "agent.sqlite");
  if (!existsSync(sourceDbPath)) {
    throw new Error("agent.sqlite does not exist yet.");
  }
  const backupsDir = getBackupsDir(runtimeDir);
  mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `agent-${stamp}.sqlite`;
  const targetPath = join(backupsDir, filename);

  const db = new DatabaseSync(sourceDbPath, { readOnly: true });
  try {
    const escaped = targetPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }

  const stat = statSync(targetPath);
  const all = listWatchdogBackups(runtimeDir);
  const keep = Math.max(1, Math.floor(retainCount));
  for (const old of all.slice(keep)) {
    try {
      unlinkSync(old.path);
    } catch {
      // Ignore
    }
  }

  const entry: WatchdogBackupEntry = {
    name: basename(targetPath),
    path: targetPath,
    sizeBytes: stat.size,
    createdAt: new Date(stat.mtimeMs).toISOString(),
  };

  appendWatchdogAudit(dataDir, {
    timestamp: new Date().toISOString(),
    type: "backup",
    summary: `Created SQLite backup ${entry.name} (${Math.round(entry.sizeBytes / 1024)} KiB)`,
    details: { name: entry.name, sizeBytes: entry.sizeBytes },
  });

  return entry;
}
