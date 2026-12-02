import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { MemoryManager } from "@pi-phoenix/core";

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
});
