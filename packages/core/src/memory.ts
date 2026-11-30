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
import { DatabaseSync } from "node:sqlite";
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

export class MemoryManager {
  readonly memoryDir: string;
  readonly dbPath: string;
  private readonly getLongTermMemoryPath: () => string;
  private readonly db: DatabaseSync;

  constructor(options: MemoryManagerOptions) {
    this.memoryDir = resolve(options.memoryDir);
    this.dbPath = join(resolve(options.dataDir), "memory.sqlite");
    this.getLongTermMemoryPath = options.getLongTermMemoryPath;

    mkdirSync(this.memoryDir, { recursive: true });
    mkdirSync(resolve(options.dataDir), { recursive: true });

    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_files (
        path TEXT PRIMARY KEY,
        mtime_ms REAL NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        path,
        heading,
        body,
        tokenize='porter unicode61'
      );
    `);
  }

  private listSources(): IndexedSource[] {
    const sources: IndexedSource[] = [];
    const longTermPath = resolve(this.getLongTermMemoryPath());
    if (existsSync(longTermPath)) {
      sources.push({
        relPath: "MEMORY.md",
        absPath: longTermPath,
        mtimeMs: statSync(longTermPath).mtimeMs,
      });
    }

    if (existsSync(this.memoryDir)) {
      for (const entry of readdirSync(this.memoryDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const absPath = join(this.memoryDir, entry.name);
        sources.push({
          relPath: `memory/${entry.name}`,
          absPath,
          mtimeMs: statSync(absPath).mtimeMs,
        });
      }
    }

    return sources;
  }

  syncIndex(): void {
    const sources = this.listSources();
    const byRel = new Map(sources.map((s) => [s.relPath, s]));
    const existingRows = this.db.prepare("SELECT path, mtime_ms FROM memory_files").all() as {
      path: string;
      mtime_ms: number;
    }[];
    const existingMap = new Map(existingRows.map((r) => [r.path, r.mtime_ms]));

    const deleteFts = this.db.prepare("DELETE FROM memory_fts WHERE path = ?");
    const deleteMeta = this.db.prepare("DELETE FROM memory_files WHERE path = ?");
    const upsertMeta = this.db.prepare(
      "INSERT INTO memory_files (path, mtime_ms) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET mtime_ms = excluded.mtime_ms",
    );
    const insertFts = this.db.prepare(
      "INSERT INTO memory_fts (path, heading, body) VALUES (?, ?, ?)",
    );

    this.db.exec("BEGIN");
    try {
      for (const oldPath of existingMap.keys()) {
        if (!byRel.has(oldPath)) {
          deleteFts.run(oldPath);
          deleteMeta.run(oldPath);
        }
      }

      for (const src of sources) {
        const prevMtime = existingMap.get(src.relPath);
        if (prevMtime === src.mtimeMs) continue;

        deleteFts.run(src.relPath);
        const content = readFileSync(src.absPath, "utf8");
        for (const chunk of splitMarkdownChunks(content)) {
          insertFts.run(src.relPath, chunk.heading, chunk.body);
        }
        upsertMeta.run(src.relPath, src.mtimeMs);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  search(query: string, limit = 8): MemorySearchHit[] {
    this.syncIndex();
    const clampedLimit = Math.max(1, Math.min(25, limit));
    const ftsQuery = buildFtsQuery(query);
    if (ftsQuery !== null) {
      try {
        const rows = this.db
          .prepare(
            "SELECT path, heading, snippet(memory_fts, 2, '[', ']', '...', 24) AS snippet FROM memory_fts WHERE memory_fts MATCH ? ORDER BY bm25(memory_fts) LIMIT ?",
          )
          .all(ftsQuery, clampedLimit) as unknown as MemorySearchHit[];
        if (rows.length > 0) return rows;
      } catch {
        // Fallback to substring search below
      }
    }

    const needle = `%${query.trim()}%`;
    if (needle === "%%") return [];
    const fallback = this.db
      .prepare(
        "SELECT path, heading, substr(body, 1, 240) AS snippet FROM memory_fts WHERE body LIKE ? LIMIT ?",
      )
      .all(needle, clampedLimit) as unknown as MemorySearchHit[];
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
