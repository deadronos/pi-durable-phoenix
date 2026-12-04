import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { MemoryManager } from "@pi-phoenix/memory/storage";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-memory-"));
  const dataDir = join(dir, "data");
  const memoryDir = join(dir, "memory");
  const longTerm = join(dir, "MEMORY.md");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(memoryDir, { recursive: true });
  writeFileSync(longTerm, "# MEMORY.md — Long-Term Notes\n\nDurable notes live here.\n", "utf8");
  const manager = new MemoryManager({
    dataDir,
    memoryDir,
    getLongTermMemoryPath: () => longTerm,
  });
  return {
    dir,
    dataDir,
    manager,
    memoryDir,
    longTerm,
    cleanup: () => {
      manager.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("memory index (#116)", () => {
  it("runs the database in WAL mode with a bounded busy timeout", () => {
    const f = fixture();
    try {
      const info = f.manager.info();
      assert.equal(info.journalMode, "wal", "journal_mode is persistent in the file header");
      assert.equal(info.busyTimeoutMs, 5000);
      // A separate connection shares the file's WAL mode, not the busy timeout (that one is
      // per-connection), which is exactly why `info()` reads the manager's own connection.
      const db = new DatabaseSync(f.manager.dbPath, { readOnly: true });
      try {
        const journal = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
        assert.equal(journal.journal_mode, "wal");
      } finally {
        db.close();
      }
    } finally {
      f.cleanup();
    }
  });

  it("treats LIKE wildcards in a query as literal text", () => {
    const f = fixture();
    try {
      writeFileSync(
        join(f.memoryDir, "2026-12-01.md"),
        "# Daily\n\nBattery was at 100% after the fix.\n",
        "utf8",
      );
      writeFileSync(
        join(f.memoryDir, "2026-12-02.md"),
        "# Daily\n\nNothing percentage-shaped happened today.\n",
        "utf8",
      );
      f.manager.syncIndex();

      // `%` used to fall through to `LIKE '%%%'`, which matched every indexed chunk.
      const percent = f.manager.search("%", 25);
      assert.equal(percent.length, 1);
      assert.equal(percent[0]?.path, "memory/2026-12-01.md");

      // `_` is the single-character wildcard: `a_b` must not match `axb`.
      writeFileSync(
        join(f.memoryDir, "2026-12-03.md"),
        "# Daily\n\nidentifier a_b here.\n",
        "utf8",
      );
      writeFileSync(
        join(f.memoryDir, "2026-12-04.md"),
        "# Daily\n\nidentifier axb here.\n",
        "utf8",
      );
      f.manager.syncIndex();
      const underscore = f.manager.search("a_b", 25).map((hit) => hit.path);
      assert.deepEqual(underscore, ["memory/2026-12-03.md"]);
    } finally {
      f.cleanup();
    }
  });

  it("re-indexes only what changed", () => {
    const f = fixture();
    try {
      const daily = join(f.memoryDir, "2026-12-05.md");
      writeFileSync(daily, "# Daily\n\nalpha entry.\n", "utf8");
      f.manager.syncIndex();
      assert.equal(f.manager.search("alpha").length, 1);

      // Same mtime, different body: the cached path→mtime map must still be the source of truth, so
      // an untouched file is never re-read. A new write does move the mtime and is picked up.
      const before = f.manager.search("alpha").length;
      writeFileSync(daily, "# Daily\n\nalpha entry and beta entry.\n", "utf8");
      f.manager.syncIndex();
      assert.equal(before, 1);
      assert.equal(f.manager.search("beta").length, 1, "a real change is indexed");

      // A removed file leaves the index.
      rmSync(daily);
      f.manager.syncIndex();
      assert.equal(f.manager.search("alpha").length, 0);
    } finally {
      f.cleanup();
    }
  });

  // #116 (P2): keying on mtime alone misses a rewrite that preserved the timestamp — `cp -p`, a
  // restore with preserved mtimes, a coarse-timestamp filesystem. The size catches it.
  it("notices a rewrite that kept the mtime because the size changed", () => {
    const f = fixture();
    try {
      const daily = join(f.memoryDir, "2026-12-06.md");
      writeFileSync(daily, "# Daily\n\nold body.\n", "utf8");
      f.manager.syncIndex();
      const original = statSync(daily);

      writeFileSync(daily, "# Daily\n\na replacement body, longer than before.\n", "utf8");
      utimesSync(daily, original.atimeMs / 1000, original.mtimeMs / 1000);
      const restored = statSync(daily);
      assert.equal(restored.mtimeMs, original.mtimeMs, "the premise: the mtime did not move");
      assert.notEqual(restored.size, original.size, "the premise: the size did");

      f.manager.syncIndex();
      assert.equal(f.manager.search("replacement").length, 1, "the new body is indexed");
      assert.equal(f.manager.search("old").length, 0, "the old body is gone from the index");
    } finally {
      f.cleanup();
    }
  });

  // #116 (P2): the map is loaded once. If another connection rewrites the index — a restored
  // `memory.sqlite`, a second writer — the map must be reloaded, not trusted.
  it("reloads the indexed map after another connection changed the database", () => {
    const f = fixture();
    try {
      writeFileSync(join(f.memoryDir, "2026-12-07.md"), "# Daily\n\ngamma entry.\n", "utf8");
      f.manager.syncIndex();
      assert.equal(f.manager.search("gamma").length, 1);

      // A second connection throws the whole index away.
      const other = new DatabaseSync(f.manager.dbPath);
      try {
        other.exec("DELETE FROM memory_fts; DELETE FROM memory_files;");
      } finally {
        other.close();
      }

      // `PRAGMA data_version` changed, so the map is discarded and the index rebuilt from disk. A
      // stale map would skip every file and answer 0 here, forever.
      assert.equal(f.manager.search("gamma").length, 1);
      const rows = new DatabaseSync(f.manager.dbPath, { readOnly: true });
      try {
        const count = rows.prepare("SELECT count(*) AS n FROM memory_files").get() as { n: number };
        assert.equal(count.n, 2, "MEMORY.md and the daily file");
      } finally {
        rows.close();
      }
    } finally {
      f.cleanup();
    }
  });

  it("opens an existing legacy database without size_bytes and recalls notes (#207)", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-memory-legacy-"));
    try {
      const dataDir = join(dir, "data");
      const memoryDir = join(dir, "memory");
      const longTerm = join(dir, "MEMORY.md");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(memoryDir, { recursive: true });

      const daily = join(memoryDir, "2026-11-20.md");
      writeFileSync(longTerm, "# MEMORY.md\n\n## Core\nLegacy long-term recall fact.\n", "utf8");
      writeFileSync(daily, "# Daily\n\n## Ops\nLegacy daily incident note.\n", "utf8");

      const dbPath = join(dataDir, "memory.sqlite");
      const legacyDb = new DatabaseSync(dbPath);
      try {
        legacyDb.exec(`
          CREATE TABLE memory_files (
            path TEXT PRIMARY KEY,
            mtime_ms REAL NOT NULL
          );
          CREATE VIRTUAL TABLE memory_fts USING fts5(
            path,
            heading,
            body,
            tokenize='porter unicode61'
          );
        `);
        const ltStat = statSync(longTerm);
        legacyDb
          .prepare("INSERT INTO memory_files (path, mtime_ms) VALUES (?, ?)")
          .run("MEMORY.md", ltStat.mtimeMs);
        legacyDb
          .prepare("INSERT INTO memory_fts (path, heading, body) VALUES (?, ?, ?)")
          .run("MEMORY.md", "Core", "Stale legacy body");
      } finally {
        legacyDb.close();
      }

      const manager = new MemoryManager({
        dataDir,
        memoryDir,
        getLongTermMemoryPath: () => longTerm,
      });
      try {
        assert.equal(manager.dbPath, dbPath);
        const longTermHits = manager.search("Legacy long-term recall");
        assert.equal(longTermHits.length, 1);
        assert.equal(longTermHits[0]?.path, "MEMORY.md");

        const dailyHits = manager.search("Legacy daily incident");
        assert.equal(dailyHits.length, 1);
        assert.equal(dailyHits[0]?.path, "memory/2026-11-20.md");

        // Re-opening the upgraded DB preserves recall on subsequent boots.
      } finally {
        manager.close();
      }

      const reopened = new MemoryManager({
        dataDir,
        memoryDir,
        getLongTermMemoryPath: () => longTerm,
      });
      try {
        assert.equal(reopened.dbPath, dbPath);
        assert.equal(reopened.info().indexedFiles, 2);
        assert.equal(reopened.search("Legacy long-term recall").length, 1);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MemoryManager.writeNote (#248)", () => {
  it("creates missing parent directories for long_term and daily notes", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-memory-mkdir-"));
    const dataDir = join(dir, "data");
    const memoryDir = join(dir, "memory");
    const nestedLongTerm = join(dir, "personas", "alice", "MEMORY.md");
    const manager = new MemoryManager({
      dataDir,
      memoryDir,
      getLongTermMemoryPath: () => nestedLongTerm,
    });
    try {
      assert.equal(existsSync(join(dir, "personas", "alice")), false);

      const longTermWrite = manager.writeNote({
        target: "long_term",
        heading: "Preferences",
        content: "Alice prefers concise deployment notes.",
        date: new Date("2026-12-04T12:30:00.000Z"),
      });
      assert.equal(longTermWrite.relativePath, "MEMORY.md");
      assert.equal(existsSync(nestedLongTerm), true);
      assert.match(
        readFileSync(nestedLongTerm, "utf8"),
        /Alice prefers concise deployment notes\./,
      );
      assert.equal(manager.search("concise deployment notes").length, 1);

      rmSync(memoryDir, { recursive: true, force: true });
      assert.equal(existsSync(memoryDir), false);

      const dailyWrite = manager.writeNote({
        target: "daily",
        content: "Daily note recreated missing directory.",
        date: new Date("2026-12-04T12:45:00.000Z"),
      });
      assert.equal(dailyWrite.relativePath, "memory/2026-12-04.md");
      assert.equal(existsSync(dailyWrite.absPath), true);
      assert.match(
        readFileSync(dailyWrite.absPath, "utf8"),
        /Daily note recreated missing directory\./,
      );
    } finally {
      manager.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
