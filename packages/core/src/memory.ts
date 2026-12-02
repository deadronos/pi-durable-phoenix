import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  CompactionTask,
  defineExtension,
  defineTool,
  hook,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

export interface MemorySearchHit {
  path: string;
  heading: string;
  snippet: string;
}

export interface MemoryManagerOptions {
  dataDir: string;
  memoryDir: string;
  getLongTermMemoryPath: () => string;
}

interface IndexedSource {
  relPath: string;
  absPath: string;
  mtimeMs: number;
  sizeBytes: number;
}

/**
 * Cache key for one version of a file: mtime **and** size (#116).
 *
 * mtime alone is not enough: a restore with preserved mtimes, `cp -p`, or a coarse-timestamp
 * filesystem can rewrite a file without moving it, and the index would keep serving the old body.
 * Same reasoning as `fileModuleRevision()` in the agent.
 */
function sourceRevision(source: { mtimeMs: number; sizeBytes: number }): string {
  return `${String(source.mtimeMs)}:${String(source.sizeBytes)}`;
}

function todayDateStr(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function splitMarkdownChunks(text: string): { heading: string; body: string }[] {
  const lines = text.split(/\r?\n/);
  const chunks: { heading: string; body: string }[] = [];
  let currentHeading = "(top)";
  let buf: string[] = [];

  for (const line of lines) {
    if (/^#{1,3}\s+/.test(line)) {
      const body = buf.join("\n").trim();
      if (body.length > 0) {
        chunks.push({ heading: currentHeading, body });
      }
      currentHeading = line.replace(/^#{1,3}\s+/, "").trim() || "(heading)";
      buf = [line];
    } else {
      buf.push(line);
    }
  }

  const tail = buf.join("\n").trim();
  if (tail.length > 0) {
    chunks.push({ heading: currentHeading, body: tail });
  }

  return chunks;
}

function buildFtsQuery(rawQuery: string): string | null {
  const tokens = rawQuery
    .trim()
    .split(/[^\p{L}\p{N}_-]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t.replaceAll('"', '""')}"*`).join(" ");
}

/**
 * Literal `%`/`_` in a substring search must not act as wildcards (#116): without this, a query of
 * `%` matched every row and `a_b` matched `axb`.
 */
function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

export class MemoryManager {
  readonly memoryDir: string;
  readonly dbPath: string;
  private readonly getLongTermMemoryPath: () => string;
  private readonly db: DatabaseSync;
  /** Prepared once per connection: re-preparing on every search/poll was measurable (#116). */
  private readonly statements: {
    selectMeta: StatementSync;
    deleteFts: StatementSync;
    deleteMeta: StatementSync;
    upsertMeta: StatementSync;
    insertFts: StatementSync;
    searchFts: StatementSync;
    searchLike: StatementSync;
    selectDataVersion: StatementSync;
  };
  /** `path → "mtime_ms:size_bytes"` of what the index already holds; loaded from the DB on first sync. */
  private indexedRevisions: Map<string, string> | undefined;
  /** `PRAGMA data_version` at the last map load: a change means another connection rewrote the DB. */
  private dataVersion: number | undefined;

  constructor(options: MemoryManagerOptions) {
    this.memoryDir = resolve(options.memoryDir);
    this.dbPath = join(resolve(options.dataDir), "memory.sqlite");
    this.getLongTermMemoryPath = options.getLongTermMemoryPath;

    mkdirSync(this.memoryDir, { recursive: true });
    mkdirSync(resolve(options.dataDir), { recursive: true });

    this.db = new DatabaseSync(this.dbPath);
    // WAL + a bounded busy timeout: `memory_search` and the compaction checkpoint write from the
    // agent while `memory_write` may run in the same tick, and two connections on a rollback journal
    // serialize with SQLITE_BUSY instead of queueing (#116). The index is derived from the markdown
    // files, so a NORMAL checkpoint is safe: a lost tail is rebuilt from disk on the next sync.
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS memory_files (
        path TEXT PRIMARY KEY,
        mtime_ms REAL NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT -1
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        path,
        heading,
        body,
        tokenize='porter unicode61'
      );
    `);

    // A database written by an older build has no `size_bytes`; `-1` matches no real size, so every
    // file is re-read once after the upgrade instead of staying indexed under a weaker key.
    const columns = this.db.prepare("PRAGMA table_info(memory_files)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "size_bytes")) {
      this.db.exec("ALTER TABLE memory_files ADD COLUMN size_bytes INTEGER NOT NULL DEFAULT -1");
    }

    this.statements = {
      selectMeta: this.db.prepare("SELECT path, mtime_ms, size_bytes FROM memory_files"),
      deleteFts: this.db.prepare("DELETE FROM memory_fts WHERE path = ?"),
      deleteMeta: this.db.prepare("DELETE FROM memory_files WHERE path = ?"),
      upsertMeta: this.db.prepare(
        "INSERT INTO memory_files (path, mtime_ms, size_bytes) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET mtime_ms = excluded.mtime_ms, size_bytes = excluded.size_bytes",
      ),
      insertFts: this.db.prepare("INSERT INTO memory_fts (path, heading, body) VALUES (?, ?, ?)"),
      searchFts: this.db.prepare(
        "SELECT path, heading, snippet(memory_fts, 2, '[', ']', '...', 24) AS snippet FROM memory_fts WHERE memory_fts MATCH ? ORDER BY bm25(memory_fts) LIMIT ?",
      ),
      searchLike: this.db.prepare(
        "SELECT path, heading, substr(body, 1, 240) AS snippet FROM memory_fts WHERE body LIKE ? ESCAPE '\\' LIMIT ?",
      ),
      selectDataVersion: this.db.prepare("PRAGMA data_version"),
    };
  }

  private listSources(): IndexedSource[] {
    const sources: IndexedSource[] = [];
    const longTermPath = resolve(this.getLongTermMemoryPath());
    if (existsSync(longTermPath)) {
      const stat = statSync(longTermPath);
      sources.push({
        relPath: "MEMORY.md",
        absPath: longTermPath,
        mtimeMs: stat.mtimeMs,
        sizeBytes: stat.size,
      });
    }

    if (existsSync(this.memoryDir)) {
      for (const entry of readdirSync(this.memoryDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const absPath = join(this.memoryDir, entry.name);
        const stat = statSync(absPath);
        sources.push({
          relPath: `memory/${entry.name}`,
          absPath,
          mtimeMs: stat.mtimeMs,
          sizeBytes: stat.size,
        });
      }
    }

    return sources;
  }

  syncIndex(): void {
    const sources = this.listSources();
    // Another connection changed the database — a restore that replaced `memory.sqlite`, a second
    // writer — and this map is stale even if this process never wrote to it (#116).
    const dataVersion = this.readDataVersion();
    if (this.indexedRevisions === undefined || dataVersion !== this.dataVersion) {
      this.indexedRevisions = this.loadIndexedRevisions();
      this.dataVersion = dataVersion;
    }
    const existingMap = this.indexedRevisions;
    const byRel = new Map(sources.map((s) => [s.relPath, s]));

    // Diff first, write second: an unchanged workspace did not need a transaction, and `search()`
    // calls this on every query (#116).
    const removed = [...existingMap.keys()].filter((oldPath) => !byRel.has(oldPath));
    const changed = sources.filter((src) => existingMap.get(src.relPath) !== sourceRevision(src));
    if (removed.length === 0 && changed.length === 0) return;

    // `IMMEDIATE` takes the write lock up front: a deferred transaction that already holds a read
    // lock fails the upgrade with `SQLITE_BUSY` immediately, which bypasses `busy_timeout` (#116).
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const oldPath of removed) {
        this.statements.deleteFts.run(oldPath);
        this.statements.deleteMeta.run(oldPath);
      }

      for (const src of changed) {
        this.statements.deleteFts.run(src.relPath);
        const content = readFileSync(src.absPath, "utf8");
        for (const chunk of splitMarkdownChunks(content)) {
          this.statements.insertFts.run(src.relPath, chunk.heading, chunk.body);
        }
        this.statements.upsertMeta.run(src.relPath, src.mtimeMs, src.sizeBytes);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    for (const oldPath of removed) existingMap.delete(oldPath);
    for (const src of changed) existingMap.set(src.relPath, sourceRevision(src));
  }

  private readDataVersion(): number | undefined {
    try {
      const row = this.statements.selectDataVersion.get() as { data_version?: number } | undefined;
      return row?.data_version;
    } catch {
      // A missing pragma must not break indexing: fall through to the cached map.
      return this.dataVersion;
    }
  }

  private loadIndexedRevisions(): Map<string, string> {
    const rows = this.statements.selectMeta.all() as {
      path: string;
      mtime_ms: number;
      size_bytes: number;
    }[];
    const map = new Map(rows.map((r) => [r.path, `${String(r.mtime_ms)}:${String(r.size_bytes)}`]));
    this.indexedRevisions = map;
    return map;
  }

  search(query: string, limit = 8): MemorySearchHit[] {
    this.syncIndex();
    const clampedLimit = Math.max(1, Math.min(25, limit));
    const ftsQuery = buildFtsQuery(query);
    if (ftsQuery !== null) {
      try {
        const rows = this.statements.searchFts.all(
          ftsQuery,
          clampedLimit,
        ) as unknown as MemorySearchHit[];
        if (rows.length > 0) return rows;
      } catch {
        // Fallback to substring search below
      }
    }

    const trimmed = query.trim();
    if (trimmed === "") return [];
    const fallback = this.statements.searchLike.all(
      `%${escapeLike(trimmed)}%`,
      clampedLimit,
    ) as unknown as MemorySearchHit[];
    return fallback;
  }

  writeNote(input: {
    content: string;
    target?: "daily" | "long_term";
    heading?: string;
    date?: Date;
  }): { relativePath: string; absPath: string } {
    const target = input.target ?? "daily";
    const now = input.date ?? new Date();
    const absPath =
      target === "long_term"
        ? resolve(this.getLongTermMemoryPath())
        : join(this.memoryDir, `${todayDateStr(now)}.md`);
    const relativePath = target === "long_term" ? "MEMORY.md" : `memory/${todayDateStr(now)}.md`;

    if (!existsSync(absPath)) {
      const header =
        target === "long_term"
          ? "# MEMORY.md — Long-Term Notes\n\n"
          : `# Daily Memory — ${todayDateStr(now)}\n\n`;
      writeFileSync(absPath, header, "utf8");
    }

    const timeLabel = now.toISOString().slice(11, 16);
    const sectionHeader = input.heading?.trim()
      ? `## ${input.heading.trim()} (${timeLabel} UTC)\n`
      : `- **[${timeLabel} UTC]** `;
    const line =
      input.heading?.trim() !== undefined && input.heading.trim() !== ""
        ? `\n${sectionHeader}${input.content.trim()}\n`
        : `${sectionHeader}${input.content.trim()}\n`;

    appendFileSync(absPath, line, "utf8");
    this.syncIndex();
    return { relativePath, absPath };
  }

  readNote(relativePath = "MEMORY.md", offset = 1, limit = 200): { path: string; text: string } {
    let absPath: string;
    const normalized = relativePath.trim();
    if (normalized === "MEMORY.md") {
      absPath = resolve(this.getLongTermMemoryPath());
    } else {
      const cleanName = basename(normalized);
      if (!cleanName.endsWith(".md")) {
        throw new Error(`Invalid memory file path: ${relativePath}`);
      }
      absPath = join(this.memoryDir, cleanName);
    }

    if (!existsSync(absPath)) {
      return { path: normalized, text: `(File not found: ${normalized})` };
    }

    const lines = readFileSync(absPath, "utf8").split(/\r?\n/);
    const startIdx = Math.max(0, offset - 1);
    const endIdx = Math.min(lines.length, startIdx + Math.max(1, limit));
    const slice = lines.slice(startIdx, endIdx);
    const formatted = slice.map((line, i) => `${startIdx + i + 1}: ${line}`).join("\n");
    return { path: normalized, text: formatted || "(empty)" };
  }

  listFiles(): string[] {
    return this.listSources()
      .map((s) => s.relPath)
      .toSorted()
      .toReversed();
  }

  /**
   * Connection diagnostics (#116): `journal_mode` and `busy_timeout` are per-connection, so the only
   * honest way to report them is from the connection that serves the tools. `journalMode` is also
   * persistent in the file header, which is why a read-only observer sees `wal` too.
   */
  info(): { journalMode: string; busyTimeoutMs: number; indexedFiles: number } {
    const journal = this.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    const busy = this.db.prepare("PRAGMA busy_timeout").get() as { timeout: number };
    const count = this.db.prepare("SELECT count(*) AS n FROM memory_files").get() as { n: number };
    return {
      journalMode: journal.journal_mode,
      busyTimeoutMs: busy.timeout,
      indexedFiles: count.n,
    };
  }

  close(): void {
    this.db.close();
  }
}

export function createMemoryExtension(memoryManager: MemoryManager) {
  const memorySearch = defineTool({
    name: "memory_search",
    description:
      "Search long-term MEMORY.md and daily memory/YYYY-MM-DD.md logs using SQLite FTS5 full-text search.",
    parameters: obj({
      query: str({ description: "Keywords or topic to search for in memory." }),
      limit: opt(int({ minimum: 1, maximum: 25 })),
    }),
    replay: "safe",
    execute: async (args) => {
      const hits = memoryManager.search(args.query, args.limit ?? 8);
      if (hits.length === 0) {
        return { output: [{ type: "text", text: "No memory matches found." }] };
      }
      const formatted = hits.map((h) => `• ${h.path} (${h.heading}):\n  ${h.snippet}`).join("\n\n");
      return { output: [{ type: "text", text: formatted }] };
    },
  });

  const memoryWrite = defineTool({
    name: "memory_write",
    description:
      "Persist a durable note to daily memory (memory/YYYY-MM-DD.md) or evergreen long-term memory (MEMORY.md).",
    parameters: obj({
      content: str({ description: "Fact, decision, or note to remember." }),
      target: opt(oneOf(["daily", "long_term"])),
      heading: opt(str({ description: "Optional markdown heading for the note." })),
    }),
    execute: async (args) => {
      const saved = memoryManager.writeNote({
        content: args.content,
        target: args.target,
        heading: args.heading,
      });
      return {
        output: [{ type: "text", text: `Saved note to ${saved.relativePath}.` }],
      };
    },
  });

  const memoryRead = defineTool({
    name: "memory_read",
    description:
      'Read lines from MEMORY.md or a daily file like "memory/2026-11-30.md". Leave path empty to list available memory files.',
    parameters: obj({
      path: opt(str({ description: 'Memory path ("MEMORY.md" or "memory/YYYY-MM-DD.md").' })),
      offset: opt(int({ minimum: 1 })),
      limit: opt(int({ minimum: 1, maximum: 500 })),
    }),
    replay: "safe",
    execute: async (args) => {
      if (!args.path) {
        const files = memoryManager.listFiles();
        return {
          output: [
            {
              type: "text",
              text: files.length > 0 ? files.join("\n") : "No memory files created yet.",
            },
          ],
        };
      }
      const res = memoryManager.readNote(args.path, args.offset ?? 1, args.limit ?? 200);
      return { output: [{ type: "text", text: res.text }] };
    },
  });

  return defineExtension({
    name: "phoenix-memory",
    tools: [memorySearch, memoryWrite, memoryRead],
    hooks: [
      hook(CompactionTask, {
        beforeCompact: async (compaction, api, context) => {
          if (api.conversationId !== ROOT_CONVERSATION_ID) {
            return undefined;
          }
          const memoKey = `memory_flush:${compaction.firstKept}:${compaction.entries.length}`;
          const flushed = await api.memo<boolean>(memoKey, context);
          if (flushed) return undefined;

          const noteLines = [
            `Compacted ${compaction.entries.length} entries (reason=${compaction.reason}, firstKept=${compaction.firstKept}).`,
          ];
          if (compaction.instructions) {
            noteLines.push(`Instructions: ${compaction.instructions}`);
          }
          memoryManager.writeNote({
            target: "daily",
            heading: "Pre-Compaction Checkpoint",
            content: noteLines.join(" "),
          });
          await api.memo(memoKey, true, context);
          return undefined;
        },
      }),
    ],
  });
}
