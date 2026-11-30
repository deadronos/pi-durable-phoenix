import { DatabaseSync } from "node:sqlite";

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

export class TelegramDeliveryQueue {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS telegram_delivery (
        id TEXT PRIMARY KEY,
        chat_id INTEGER NOT NULL,
        input TEXT,
        chunks TEXT,
        next_chunk INTEGER NOT NULL DEFAULT 0,
        progress_id INTEGER,
        done INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS telegram_delivery_pending ON telegram_delivery(done);
    `);
  }

  enqueueInput(input: TelegramInput): void {
    this.db
      .prepare("INSERT OR IGNORE INTO telegram_delivery (id, chat_id, input) VALUES (?, ?, ?)")
      .run(input.id, input.chatId, JSON.stringify(input));
  }

  enqueueMessage(id: string, chatId: number, chunks: string[]): void {
    this.db
      .prepare("INSERT OR IGNORE INTO telegram_delivery (id, chat_id, chunks) VALUES (?, ?, ?)")
      .run(id, chatId, JSON.stringify(chunks));
  }

  pending() {
    const rows = this.db
      .prepare("SELECT * FROM telegram_delivery WHERE done = 0 ORDER BY rowid")
      .all() as unknown as DeliveryRow[];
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
    this.db
      .prepare("UPDATE telegram_delivery SET input = NULL, chunks = ? WHERE id = ? AND done = 0")
      .run(JSON.stringify(chunks), id);
  }

  saveProgress(id: string, progressId: number): void {
    this.db
      .prepare("UPDATE telegram_delivery SET progress_id = ? WHERE id = ?")
      .run(progressId, id);
  }

  confirmChunk(id: string, index: number): void {
    this.db
      .prepare(`
        UPDATE telegram_delivery SET
          next_chunk = next_chunk + 1,
          done = CASE WHEN next_chunk + 1 = json_array_length(chunks) THEN 1 ELSE 0 END,
          chunks = CASE WHEN next_chunk + 1 = json_array_length(chunks) THEN NULL ELSE chunks END,
          progress_id = NULL
        WHERE id = ? AND next_chunk = ? AND done = 0
      `)
      .run(id, index);
  }

  close(): void {
    this.db.close();
  }
}
