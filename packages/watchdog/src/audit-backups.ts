import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
} from "node:fs";
import { basename, join } from "node:path";
// `core/src/node.ts` reaches the Node-only backup package by relative path, so the supervisor can
// use the *same* implementation as the agent instead of a second one that drifts (#92). It must never import
// anything that pulls in pi-durable — see the watchdog boundary note in architecture.md.
import {
  createBackupSet,
  listBackupSets,
  pruneBackupSets,
  type BackupSource,
} from "../../core/src/node.ts";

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

/**
 * The audit log is append-only and shared with the agent process, which appends to the same file
 * (`packages/agent/src/runtime.ts`). Reads are bounded instead of rewriting the file: a rewrite has
 * to race a concurrent appender, and losing that race loses a real audit event (#139 review — the
 * compaction pass this used to do was reverted for exactly that reason).
 */
/** Reads only need the newest events; the dashboard shows 50 and never anything older than this. */
const AUDIT_READ_TAIL_BYTES = 256 * 1024;

export function getAuditLogPath(dataDir: string): string {
  return join(dataDir, "deploy-history.jsonl");
}

export function getBackupsDir(runtimeDir: string): string {
  return join(runtimeDir, "backups");
}

export function appendWatchdogAudit(dataDir: string, event: WatchdogAuditEvent): void {
  try {
    mkdirSync(dataDir, { recursive: true });
    const path = getAuditLogPath(dataDir);
    appendFileSync(path, `${JSON.stringify(event)}\n`, "utf8");
  } catch {
    // Audit logging must never crash the watchdog supervisor
  }
}

/**
 * Read the newest `maxBytes` of a file and return its complete lines.
 *
 * A tail read usually begins mid-line (and possibly mid-UTF-8-sequence), so the first fragment is
 * dropped unless the read started at byte 0. Never loads the whole file: `deploy-history.jsonl` is
 * append-only and unbounded.
 */
function readTailLines(path: string, maxBytes: number): string[] {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const start = size - length;
    const buffer = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const chunk = readSync(fd, buffer, read, length - read, start + read);
      if (chunk === 0) break;
      read += chunk;
    }
    const lines = buffer.subarray(0, read).toString("utf8").split("\n");
    if (start > 0) lines.shift();
    return lines.map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Newest events first, read from the last {@link AUDIT_READ_TAIL_BYTES} of the log (#118).
 *
 * `limit` caps the count *within* that tail. The file is append-only and unbounded, so asking for
 * more events than the tail holds returns what the tail holds instead of reading the whole file —
 * the one caller (`/api/audit`) clamps to 200, and no consumer needs older history.
 */
export function readWatchdogAudit(dataDir: string, limit = 50): WatchdogAuditEvent[] {
  const path = getAuditLogPath(dataDir);
  if (!existsSync(path)) {
    return [];
  }
  try {
    const lines = readTailLines(path, AUDIT_READ_TAIL_BYTES);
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
