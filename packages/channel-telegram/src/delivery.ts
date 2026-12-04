import { DatabaseSync, type StatementSync } from "node:sqlite";

export interface TelegramInput {
  id: string;
  chatId: number;
  userId: number;
  text: string;
  whenBusy: "followUp" | "steer";
}

interface DeliveryRow {
  id: string;
  chat_id: number;
  input: string | null;
  chunks: string | null;
  next_chunk: number;
  progress_id: number | null;
}

/** Completed receipts younger than this stay for crash-time replay; older ones are pruned. */
export const DELIVERY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export class TelegramDeliveryQueue {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly statements: {
    enqueueInput: StatementSync;
    enqueueMessage: StatementSync;
    pending: StatementSync;
    saveReply: StatementSync;
    saveProgress: StatementSync;
    confirmChunk: StatementSync;
    markDone: StatementSync;
    prune: StatementSync;
  };

  constructor(file: string, options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
    this.db = new DatabaseSync(file);
    // `busy_timeout` so the 1 s poll and a delivery confirmation queue instead of throwing
    // SQLITE_BUSY when the agent and the bot touch the file in the same tick (#116).
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS telegram_delivery (
        id TEXT PRIMARY KEY,
        chat_id INTEGER NOT NULL,
        input TEXT,
        chunks TEXT,
        next_chunk INTEGER NOT NULL DEFAULT 0,
        progress_id INTEGER,
        done INTEGER NOT NULL DEFAULT 0
      );
    `);
    this.migrate();

    this.statements = {
      enqueueInput: this.db.prepare(
        "INSERT OR IGNORE INTO telegram_delivery (id, chat_id, input) VALUES (?, ?, ?)",
      ),
      enqueueMessage: this.db.prepare(
        "INSERT OR IGNORE INTO telegram_delivery (id, chat_id, chunks) VALUES (?, ?, ?)",
      ),
      pending: this.db.prepare("SELECT * FROM telegram_delivery WHERE done = 0 ORDER BY rowid"),
      saveReply: this.db.prepare(
        "UPDATE telegram_delivery SET input = NULL, chunks = ? WHERE id = ? AND done = 0",
      ),
      saveProgress: this.db.prepare("UPDATE telegram_delivery SET progress_id = ? WHERE id = ?"),
      confirmChunk: this.db.prepare(`
        UPDATE telegram_delivery SET
          next_chunk = next_chunk + 1,
          done = CASE WHEN next_chunk + 1 = json_array_length(chunks) THEN 1 ELSE 0 END,
          completed_at = CASE WHEN next_chunk + 1 = json_array_length(chunks) THEN ? ELSE completed_at END,
          chunks = CASE WHEN next_chunk + 1 = json_array_length(chunks) THEN NULL ELSE chunks END,
          progress_id = NULL
        WHERE id = ? AND next_chunk = ? AND done = 0
      `),
      markDone: this.db.prepare(`
        UPDATE telegram_delivery SET
          input = NULL,
          chunks = NULL,
          progress_id = NULL,
          done = 1,
          completed_at = ?
        WHERE id = ? AND done = 0
      `),
      prune: this.db.prepare(`
        DELETE FROM telegram_delivery WHERE rowid IN (
          SELECT rowid FROM telegram_delivery WHERE done = 1 AND COALESCE(completed_at, 0) <= ?
          ORDER BY rowid LIMIT ?
        )
      `),
    };
  }

  /**
   * Two schema upgrades for databases written by an older agent (#116):
   * - `completed_at`, without which a receipt cannot be aged at all;
   * - the pending index becomes partial (`WHERE done = 0`), so the 1 s poll scans the backlog
   *   instead of every receipt ever written. `IF NOT EXISTS` cannot change an existing index, so an
   *   index with the old whole-table definition is dropped and rebuilt — but only then: this runs on
   *   every open, and a rebuild scans the whole table (the very table this PR bounds) before the bot
   *   answers anything. Two overlapping processes (blue/green swap, `--watch`) can also drop it while
   *   the other polls.
   */
  private migrate(): void {
    const columns = this.db.prepare("PRAGMA table_info(telegram_delivery)").all() as {
      name: string;
    }[];
    if (!columns.some((column) => column.name === "completed_at")) {
      this.db.exec("ALTER TABLE telegram_delivery ADD COLUMN completed_at INTEGER");
    }
    const existing = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get("telegram_delivery_pending") as { sql: string | null } | undefined;
    const isPartial =
      existing?.sql !== null &&
      existing?.sql !== undefined &&
      /where\s+done\s*=\s*0/i.test(existing.sql);
    if (!isPartial) {
      this.db.exec(`
        DROP INDEX IF EXISTS telegram_delivery_pending;
        CREATE INDEX IF NOT EXISTS telegram_delivery_pending ON telegram_delivery(done) WHERE done = 0;
      `);
    }
  }

  enqueueInput(input: TelegramInput): void {
    this.statements.enqueueInput.run(input.id, input.chatId, JSON.stringify(input));
  }

  enqueueMessage(id: string, chatId: number, chunks: string[]): void {
    const nonEmpty = chunks.filter((chunk) => chunk.trim().length > 0);
    if (nonEmpty.length === 0) return;
    this.statements.enqueueMessage.run(id, chatId, JSON.stringify(nonEmpty));
  }

  pending() {
    const rows = this.statements.pending.all() as unknown as DeliveryRow[];
    return rows.map((row) => ({
      id: row.id,
      chatId: row.chat_id,
      input: row.input === null ? null : (JSON.parse(row.input) as TelegramInput),
      chunks: row.chunks === null ? null : (JSON.parse(row.chunks) as string[]),
      nextChunk: row.next_chunk,
      progressId: row.progress_id,
    }));
  }

  saveReply(id: string, chunks: string[]): void {
    const nonEmpty = chunks.filter((chunk) => chunk.trim().length > 0);
    if (nonEmpty.length === 0) {
      this.markDone(id);
      return;
    }
    this.statements.saveReply.run(JSON.stringify(nonEmpty), id);
  }

  saveProgress(id: string, progressId: number): void {
    this.statements.saveProgress.run(progressId, id);
  }

  confirmChunk(id: string, index: number): void {
    this.statements.confirmChunk.run(this.now(), id, index);
  }

  /**
   * Mark a delivery row finished without further retries (used for empty replies or permanent
   * Telegram 4xx rejections). Keeps the primary key until retention pruning so replays dedupe.
   */
  markDone(id: string): void {
    this.statements.markDone.run(this.now(), id);
  }

  /**
   * Drop completed receipts older than the retention window (#116). Nothing replays a finished
   * delivery, but every one of them was kept forever, so `telegram_delivery` grew without bound.
   * Rows written before `completed_at` existed have none and are treated as expired on the first
   * pass. `limit` keeps one pass bounded, so a long backlog drains over successive polls.
   */
  pruneCompleted(olderThanMs = DELIVERY_RETENTION_MS, limit = 200): number {
    const cutoff = this.now() - Math.max(0, olderThanMs);
    const result = this.statements.prune.run(cutoff, Math.max(1, Math.floor(limit)));
    return Number(result.changes);
  }

  close(): void {
    this.db.close();
  }
}
