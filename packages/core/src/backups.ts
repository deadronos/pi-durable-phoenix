import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

export interface BackupEntry {
  name: string;
  path: string;
  sizeBytes: number;
  createdAt: string;
  /**
   * Result of `PRAGMA integrity_check` on the copy, filled by `createSqliteBackup()` for SQLite
   * sources. The set builder reuses it instead of verifying the same file a second time (#116).
   */
  integrity?: SqliteIntegrityResult;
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
  options: {
    stamp?: string;
    verify?: (dbPath: string) => SqliteIntegrityResult;
    /**
     * Appended to the produced filename so a caller can copy under a temporary name and rename into
     * place once the whole set exists (#116). Defaults to none: `listBackups()`/`stampOf()` only see
     * names that end in `.sqlite`, so a `.tmp-<pid>` copy is invisible to every reader.
     */
    nameSuffix?: string;
  } = {},
): BackupEntry {
  if (!existsSync(sourceDbPath)) {
    throw new Error(`Source database does not exist: ${sourceDbPath}`);
  }
  mkdirSync(backupsDir, { recursive: true });
  const stamp = options.stamp ?? new Date().toISOString().replace(/[:.]/g, "-");
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "") || "agent";
  const filename = `${safePrefix}-${stamp}.sqlite${options.nameSuffix ?? ""}`;
  const targetPath = join(backupsDir, filename);

  try {
    const db = new DatabaseSync(sourceDbPath, { readOnly: true });
    try {
      const escaped = targetPath.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escaped}'`);
    } finally {
      db.close();
    }
  } catch (error) {
    // A failed copy must not leave a half-written file behind: it would be listed as a backup and
    // could survive pruning as part of a stamp it does not belong to (#116).
    removeQuietly(targetPath);
    throw error;
  }

  // An unverified backup is a hypothesis: check the copy we just produced, and refuse to keep a
  // corrupt one rather than discovering it during a restore (#57).
  const integrity = (options.verify ?? checkSqliteIntegrity)(targetPath);
  if (!integrity.ok) {
    // Best effort: the throw below is the signal that matters.
    removeQuietly(targetPath);
    throw new Error(`Backup ${filename} failed integrity_check: ${integrity.messages.join("; ")}`);
  }

  const stat = statSync(targetPath);
  return {
    name: basename(targetPath),
    path: targetPath,
    sizeBytes: stat.size,
    createdAt: new Date(stat.mtimeMs).toISOString(),
    integrity,
  };
}

/** Delete best-effort: a cleanup must never mask the error that triggered it. */
function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone, or not ours to remove.
  }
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
  options: {
    stamp?: string;
    /** Test seam (#116): counts verifications so "once per database" is provable. */
    verify?: (dbPath: string) => SqliteIntegrityResult;
  } = {},
): BackupSet {
  mkdirSync(backupsDir, { recursive: true });
  const stamp = options.stamp ?? new Date().toISOString().replace(/[:.]/g, "-");
  const manifestPath = join(backupsDir, `backup-${stamp}.json`);
  // Members are copied under `<name>.tmp-<pid>` and renamed into place only after every member
  // exists (#116). A worker killed mid-copy — container stop, OOM, SIGKILL on restart — then leaves
  // `.tmp-*` files, which `stampOf()` ignores, instead of final-named members with no manifest that
  // used to read as a healthy set. A stamp only counts once its manifest exists (`listBackupSets()`).
  const suffix = `.tmp-${String(process.pid)}`;
  sweepStaleTempFiles(backupsDir);

  interface Member {
    label: string;
    name: string;
    kind: BackupSourceKind;
    tempPath: string;
    path: string;
    integrity?: SqliteIntegrityResult;
  }
  const members: Member[] = [];

  try {
    for (const source of sources) {
      if (!existsSync(source.path)) continue;
      if (source.kind === "sqlite") {
        const entry = createSqliteBackup(source.path, backupsDir, source.label, {
          stamp,
          nameSuffix: suffix,
          ...(options.verify === undefined ? {} : { verify: options.verify }),
        });
        const name = entry.name.slice(0, -suffix.length);
        members.push({
          label: source.label,
          name,
          kind: source.kind,
          tempPath: entry.path,
          path: join(backupsDir, name),
          // `createSqliteBackup()` already verified this copy. Verifying it again here is what the
          // issue counted as a duplicate `integrity_check` (#116): one check per database.
          integrity: entry.integrity,
        });
        continue;
      }
      const safeLabel = source.label.replace(/[^a-zA-Z0-9_-]/g, "") || "file";
      const name = `${safeLabel}-${stamp}${source.path.endsWith(".json") ? ".json" : ""}`;
      const tempPath = join(backupsDir, `${name}${suffix}`);
      copyFileSync(source.path, tempPath);
      members.push({
        label: source.label,
        name,
        kind: source.kind,
        tempPath,
        path: join(backupsDir, name),
      });
    }

    if (members.length === 0) {
      throw new Error("No backup sources existed; refusing to record an empty backup set.");
    }

    for (const member of members) renameSync(member.tempPath, member.path);

    const renamed = members.map((member) => {
      const stat = statSync(member.path);
      return { member, sizeBytes: stat.size, createdAt: new Date(stat.mtimeMs).toISOString() };
    });
    const files: BackupEntry[] = renamed.map(({ member, sizeBytes, createdAt }) => ({
      name: member.name,
      path: member.path,
      sizeBytes,
      createdAt,
      ...(member.integrity === undefined ? {} : { integrity: member.integrity }),
    }));
    const manifestFiles: BackupManifestFile[] = renamed.map(({ member, sizeBytes }) => ({
      label: member.label,
      name: member.name,
      kind: member.kind,
      sizeBytes,
      ...(member.integrity === undefined ? {} : { integrity: member.integrity }),
    }));

    // The manifest is written last and atomically: it is the marker that makes a set visible, so a
    // set whose manifest is missing is not listed, not counted for retention and not reported
    // healthy (#116).
    const tempManifestPath = `${manifestPath}${suffix}`;
    writeFileSync(
      tempManifestPath,
      `${JSON.stringify({ stamp, createdAt: new Date().toISOString(), files: manifestFiles }, null, 2)}\n`,
      "utf8",
    );
    renameSync(tempManifestPath, manifestPath);

    return { stamp, files, manifestPath, createdAt: new Date().toISOString() };
  } catch (error) {
    // A partial set is worse than no set: it would restore as if the missing members never existed,
    // and pruning works by stamp, so orphans would outlive their set (#116). Removing both paths is
    // deliberate — a member may have been renamed into place before the failure.
    for (const member of members) {
      removeQuietly(member.tempPath);
      removeQuietly(member.path);
    }
    removeQuietly(`${manifestPath}${suffix}`);
    throw error;
  }
}

/** What a background backup run produced, and which path ran it. */
export interface BackupSetRun {
  set: BackupSet;
  pruned: string[];
  /**
   * Always `worker` today. Declared as a union so a future inline fallback does not change the
   * shape callers see — but do not read it as a promise that a worker failure degrades gracefully:
   * it does not, the promise rejects and the caller logs it.
   */
  mode: "worker";
}

/**
 * Snapshot a group of sources **off the event loop** (#116).
 *
 * `createBackupSet()` copies every database synchronously: `VACUUM INTO` plus `PRAGMA
 * integrity_check` on a 43 MB `agent.sqlite` blocks the agent's timers, heartbeats and HTTP
 * handlers for hundreds of milliseconds. This runs the exact same function in a worker thread, so
 * the semantics (#57/#85: one stamp per set, manifest, one integrity check per copy, corrupt copy
 * deleted, retention by set) are identical by construction, and the main thread only sees file
 * renames.
 */
export async function createBackupSetAsync(
  sources: readonly BackupSource[],
  backupsDir: string,
  options: { stamp?: string; retainCount?: number } = {},
): Promise<BackupSetRun> {
  const worker = new Worker(new URL("./backup-worker.ts", import.meta.url), {
    workerData: {
      sources: sources.map((source) => ({ ...source })),
      backupsDir,
      stamp: options.stamp,
      retainCount: options.retainCount,
    },
  });

  return await new Promise<BackupSetRun>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      void worker.terminate().catch(() => undefined);
      fn();
    };
    worker.once("message", (message: BackupWorkerMessage) => {
      finish(() => {
        if (message.ok) resolve({ ...message.result, mode: "worker" });
        else reject(new Error(message.error));
      });
    });
    worker.once("error", (error) => finish(() => reject(error)));
    worker.once("exit", (code) => {
      finish(() => reject(new Error(`Backup worker exited with code ${String(code)}.`)));
    });
  });
}

export type BackupWorkerMessage =
  | { ok: true; result: { set: BackupSet; pruned: string[] } }
  | { ok: false; error: string };

/** Backup sets, newest first, grouped by the stamp embedded in each filename. */
export function listBackupSets(backupsDir: string): BackupSet[] {
  if (!existsSync(backupsDir)) return [];
  const byStamp = new Map<string, BackupEntry[]>();
  for (const entry of listBackups(backupsDir, { includeConfig: true })) {
    if (!hasManifest(backupsDir, entry.name)) continue;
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
  for (const name of sweepStaleTempFiles(backupsDir)) removed.push(name);
  return removed;
}

/**
 * Age after which a `.tmp-*` leftover or a manifest-less stamp is garbage (#116).
 *
 * It has to be long enough to cover the tiny window in which a live writer has renamed a set's
 * members but not yet written its manifest: deleting what that writer just produced would leave a
 * manifest pointing at missing files.
 */
const STALE_TEMP_MS = 60 * 60 * 1000;

/**
 * Delete leftovers of interrupted writes: `<name>.tmp-<pid>` copies and member files of a stamp that
 * never got a manifest. Both are invisible to `listBackupSets()`, so without this they would
 * accumulate forever.
 */
/**
 * Delete leftovers of interrupted writes: `<name>.tmp-<pid>` copies and member files of a stamp that
 * never got a manifest. Neither is visible to `listBackupSets()`, so without this they would
 * accumulate forever (#116).
 */
function sweepStaleTempFiles(backupsDir: string, now = Date.now()): string[] {
  let names: string[];
  try {
    names = readdirSync(backupsDir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const isTemp = name.includes(".tmp-");
    // A manifest is the marker of a finished set, never garbage.
    if (!isTemp && name.startsWith("backup-")) continue;
    const stamp = stampOf(name);
    if (!isTemp && stamp === undefined) continue;
    const fullPath = join(backupsDir, name);
    let stat: { mtimeMs: number; isFile(): boolean };
    try {
      stat = statSync(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    // A live writer may still rename its temporary members into place.
    if (now - stat.mtimeMs < STALE_TEMP_MS) continue;
    if (!isTemp && hasManifest(backupsDir, name)) continue;
    try {
      unlinkSync(fullPath);
      removed.push(name);
    } catch {
      // Ignore concurrent deletion
    }
  }
  return removed;
}

/** Does the manifest for `fileName`'s stamp exist? A set is only a set once it does. */
function hasManifest(backupsDir: string, fileName: string): boolean {
  const stamp = stampOf(fileName);
  if (stamp === undefined) return false;
  try {
    return statSync(join(backupsDir, `backup-${stamp}.json`)).isFile();
  } catch {
    return false;
  }
}

/**
 * Filenames look like `agent-2026-12-01T14-30-00-000Z.sqlite` or
 * `pre-pr49-2026-12-01T14-30-00-000Z.sqlite`; the stamp is everything between the label and the
 * extension. The label may contain `-` and `_` (both are produced by `createSqliteBackup()`'s
 * sanitizer), so the label is matched lazily: it stops at the first hyphen that starts a stamp.
 * Before #116 the label class excluded `-`, so a hyphenated label produced a set that
 * `listBackupSets()` could not see and `pruneBackupSets()` therefore never deleted.
 */
const BACKUP_NAME_RE = /^[a-zA-Z0-9_-]+?-(\d{4}-\d{2}-\d{2}T[0-9-]+Z)\.(sqlite|json)$/;

function stampOf(name: string): string | undefined {
  const match = BACKUP_NAME_RE.exec(name);
  return match?.[1];
}
