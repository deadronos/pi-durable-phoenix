import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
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
  /**
   * `session` covers the session supervisor (#126): `details.action` is `nudge`, `reclaim` or
   * `lease-stale`, so one audit trail carries every "a session stopped making progress" event.
   */
  type: "boot" | "swap" | "rollback" | "backup" | "approval" | "error" | "session";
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
  options: { stamp?: string } = {},
): BackupEntry {
  if (!existsSync(sourceDbPath)) {
    throw new Error(`Source database does not exist: ${sourceDbPath}`);
  }
  mkdirSync(backupsDir, { recursive: true });
  const stamp = options.stamp ?? new Date().toISOString().replace(/[:.]/g, "-");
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

  // An unverified backup is a hypothesis: check the copy we just produced, and refuse to keep a
  // corrupt one rather than discovering it during a restore (#57).
  const integrity = checkSqliteIntegrity(targetPath);
  if (!integrity.ok) {
    try {
      unlinkSync(targetPath);
    } catch {
      // Best effort: the throw below is the signal that matters.
    }
    throw new Error(`Backup ${filename} failed integrity_check: ${integrity.messages.join("; ")}`);
  }

  const stat = statSync(targetPath);
  return {
    name: basename(targetPath),
    path: targetPath,
    sizeBytes: stat.size,
    createdAt: new Date(stat.mtimeMs).toISOString(),
  };
}

export function listBackups(
  backupsDir: string,
  options: { includeConfig?: boolean } = {},
): BackupEntry[] {
  if (!existsSync(backupsDir)) {
    return [];
  }
  const entries: BackupEntry[] = [];
  for (const name of readdirSync(backupsDir)) {
    const isMember =
      name.endsWith(".sqlite") ||
      (options.includeConfig === true && name.endsWith(".json") && !name.startsWith("backup-"));
    if (!isMember) continue;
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

export interface SqliteIntegrityResult {
  ok: boolean;
  messages: string[];
}

/** `PRAGMA integrity_check` against a produced (or restored) database file. */
export function checkSqliteIntegrity(dbPath: string): SqliteIntegrityResult {
  if (!existsSync(dbPath)) {
    return { ok: false, messages: [`missing file: ${dbPath}`] };
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
    const messages = rows
      .map((row) => String(Object.values(row)[0] ?? ""))
      .filter((message) => message !== "");
    return { ok: messages.length === 1 && messages[0] === "ok", messages };
  } catch (err) {
    return { ok: false, messages: [String(err)] };
  } finally {
    db?.close();
  }
}

export type BackupSourceKind = "sqlite" | "file";

export interface BackupSource {
  /** Prefix in the produced filename, e.g. `agent` → `agent-<stamp>.sqlite`. */
  label: string;
  path: string;
  kind: BackupSourceKind;
}

export interface BackupManifestFile {
  label: string;
  name: string;
  kind: BackupSourceKind;
  sizeBytes: number;
  integrity?: SqliteIntegrityResult;
}

export interface BackupSet {
  stamp: string;
  files: BackupEntry[];
  manifestPath: string;
  createdAt: string;
}

/**
 * Snapshot a group of sources under one timestamp (#57).
 *
 * One stamp for the whole set is what makes a restore coherent: `agent.sqlite` alone is not a
 * restore, because `memory.sqlite` and `phoenix.config.json` are written against it.
 */
export function createBackupSet(
  sources: readonly BackupSource[],
  backupsDir: string,
  options: { stamp?: string } = {},
): BackupSet {
  mkdirSync(backupsDir, { recursive: true });
  const stamp = options.stamp ?? new Date().toISOString().replace(/[:.]/g, "-");
  const files: BackupEntry[] = [];
  const manifestFiles: BackupManifestFile[] = [];

  for (const source of sources) {
    if (!existsSync(source.path)) continue;
    if (source.kind === "sqlite") {
      const entry = createSqliteBackup(source.path, backupsDir, source.label, { stamp });
      files.push(entry);
      manifestFiles.push({
        label: source.label,
        name: entry.name,
        kind: source.kind,
        sizeBytes: entry.sizeBytes,
        integrity: checkSqliteIntegrity(entry.path),
      });
      continue;
    }
    const safeLabel = source.label.replace(/[^a-zA-Z0-9_-]/g, "") || "file";
    const name = `${safeLabel}-${stamp}${source.path.endsWith(".json") ? ".json" : ""}`;
    const targetPath = join(backupsDir, name);
    copyFileSync(source.path, targetPath);
    const stat = statSync(targetPath);
    files.push({
      name,
      path: targetPath,
      sizeBytes: stat.size,
      createdAt: new Date(stat.mtimeMs).toISOString(),
    });
    manifestFiles.push({
      label: source.label,
      name,
      kind: source.kind,
      sizeBytes: stat.size,
    });
  }

  if (files.length === 0) {
    throw new Error("No backup sources existed; refusing to record an empty backup set.");
  }

  const manifestPath = join(backupsDir, `backup-${stamp}.json`);
  writeFileSync(
    manifestPath,
    `${JSON.stringify({ stamp, createdAt: new Date().toISOString(), files: manifestFiles }, null, 2)}\n`,
    "utf8",
  );
  return { stamp, files, manifestPath, createdAt: new Date().toISOString() };
}

/** Backup sets, newest first, grouped by the stamp embedded in each filename. */
export function listBackupSets(backupsDir: string): BackupSet[] {
  if (!existsSync(backupsDir)) return [];
  const byStamp = new Map<string, BackupEntry[]>();
  for (const entry of listBackups(backupsDir, { includeConfig: true })) {
    const stamp = stampOf(entry.name);
    if (stamp === undefined) continue;
    const bucket = byStamp.get(stamp);
    if (bucket === undefined) byStamp.set(stamp, [entry]);
    else bucket.push(entry);
  }
  return [...byStamp.entries()]
    .map(([stamp, files]) => {
      const sorted = files.toSorted((a, b) => a.name.localeCompare(b.name));
      const newest = sorted.reduce(
        (acc, file) => (file.createdAt > acc ? file.createdAt : acc),
        "",
      );
      return {
        stamp,
        files: sorted,
        manifestPath: join(backupsDir, `backup-${stamp}.json`),
        createdAt: newest,
      };
    })
    .toSorted((a, b) => b.stamp.localeCompare(a.stamp));
}

/** Keep the newest `retainCount` sets and delete every file belonging to older ones. */
export function pruneBackupSets(backupsDir: string, retainCount: number): string[] {
  const safeRetain = Math.max(1, Math.floor(retainCount));
  const removed: string[] = [];
  for (const set of listBackupSets(backupsDir).slice(safeRetain)) {
    for (const file of set.files) {
      try {
        unlinkSync(file.path);
        removed.push(file.name);
      } catch {
        // Ignore concurrent deletion
      }
    }
    try {
      if (existsSync(set.manifestPath)) {
        unlinkSync(set.manifestPath);
        removed.push(basename(set.manifestPath));
      }
    } catch {
      // Ignore concurrent deletion
    }
  }
  return removed;
}

/**
 * Filenames look like `agent-2026-12-01T14-30-00-000Z.sqlite`; the stamp is everything between the
 * label and the extension.
 */
function stampOf(name: string): string | undefined {
  const match = /^[a-zA-Z0-9_]+-(\d{4}-\d{2}-\d{2}T[\d-]+Z)\.(sqlite|json)$/.exec(name);
  return match?.[1];
}
