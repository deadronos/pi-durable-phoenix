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

export interface BackupEntry {
  name: string;
  path: string;
  sizeBytes: number;
  createdAt: string;
}

export interface AuditEvent {
  timestamp: string;
  type: "boot" | "swap" | "rollback" | "backup" | "approval" | "error";
  slot?: string;
  generation?: number;
  summary: string;
  details?: Record<string, unknown>;
}

/**
 * Create an online SQLite snapshot using VACUUM INTO, which safely produces a
 * self-contained, defragmented copy even while WAL writers are active.
 */
export function createSqliteBackup(
  sourceDbPath: string,
  backupsDir: string,
  prefix = "agent",
): BackupEntry {
  if (!existsSync(sourceDbPath)) {
    throw new Error(`Source database does not exist: ${sourceDbPath}`);
  }
  mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "") || "agent";
  const filename = `${safePrefix}-${stamp}.sqlite`;
  const targetPath = join(backupsDir, filename);

  const db = new DatabaseSync(sourceDbPath, { readOnly: true });
  try {
    const escaped = targetPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }

  const stat = statSync(targetPath);
  return {
    name: basename(targetPath),
    path: targetPath,
    sizeBytes: stat.size,
    createdAt: new Date(stat.mtimeMs).toISOString(),
  };
}

export function listBackups(backupsDir: string): BackupEntry[] {
  if (!existsSync(backupsDir)) {
    return [];
  }
  const entries: BackupEntry[] = [];
  for (const name of readdirSync(backupsDir)) {
    if (!name.endsWith(".sqlite")) continue;
    const fullPath = join(backupsDir, name);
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
      // Ignore files removed concurrently
    }
  }
  entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return entries;
}

export function pruneBackups(backupsDir: string, retainCount: number): string[] {
  const safeRetain = Math.max(1, Math.floor(retainCount));
  const all = listBackups(backupsDir);
  const removed: string[] = [];
  for (const entry of all.slice(safeRetain)) {
    try {
      unlinkSync(entry.path);
      removed.push(entry.name);
    } catch {
      // Ignore concurrent deletion
    }
  }
  return removed;
}

export function appendAuditEvent(auditPath: string, event: AuditEvent): void {
  mkdirSync(join(auditPath, ".."), { recursive: true });
  appendFileSync(auditPath, `${JSON.stringify(event)}\n`, "utf8");
}

export function readAuditEvents(auditPath: string, limit = 50): AuditEvent[] {
  if (!existsSync(auditPath)) {
    return [];
  }
  try {
    const raw = readFileSync(auditPath, "utf8");
    const lines = raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const slice = lines.slice(-Math.max(1, limit));
    const events: AuditEvent[] = [];
    for (const line of slice) {
      try {
        events.push(JSON.parse(line) as AuditEvent);
      } catch {
        // Ignore malformed JSONL line
      }
    }
    return events.toReversed();
  } catch {
    return [];
  }
}
