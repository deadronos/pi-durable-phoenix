import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  checkSqliteIntegrity,
  createBackupSet,
  type BackupSource,
  listBackupSets,
  pruneBackupSets,
} from "@pi-phoenix/core";

function makeDb(path: string, rows: number): void {
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, text TEXT)");
  const insert = db.prepare("INSERT INTO messages (text) VALUES (?)");
  for (let i = 0; i < rows; i++) insert.run(`message ${String(i)}`);
  db.close();
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-backupset-"));
  const agent = join(dir, "agent.sqlite");
  const memory = join(dir, "memory.sqlite");
  const telegram = join(dir, "telegram.sqlite");
  const config = join(dir, "phoenix.config.json");
  makeDb(agent, 3);
  makeDb(memory, 2);
  makeDb(telegram, 1);
  writeFileSync(config, '{"version":1}\n', "utf8");
  const backupsDir = join(dir, "backups");
  const sources: BackupSource[] = [
    { label: "agent", path: agent, kind: "sqlite" },
    { label: "memory", path: memory, kind: "sqlite" },
    { label: "telegram", path: telegram, kind: "sqlite" },
    { label: "config", path: config, kind: "file" },
  ];
  return { dir, backupsDir, sources, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("backup sets (#57)", () => {
  it("snapshots every source under one stamp and verifies each database", () => {
    const f = fixture();
    try {
      const set = createBackupSet(f.sources, f.backupsDir, { stamp: "2026-12-01T15-00-00-000Z" });
      assert.equal(set.files.length, 4, "three databases and the config");
      const names = set.files.map((file) => file.name).toSorted();
      assert.deepEqual(names, [
        "agent-2026-12-01T15-00-00-000Z.sqlite",
        "config-2026-12-01T15-00-00-000Z.json",
        "memory-2026-12-01T15-00-00-000Z.sqlite",
        "telegram-2026-12-01T15-00-00-000Z.sqlite",
      ]);
      assert.ok(existsSync(set.manifestPath), "a manifest records what was in the set");

      for (const file of set.files.filter((entry) => entry.name.endsWith(".sqlite"))) {
        const integrity = checkSqliteIntegrity(file.path);
        assert.equal(integrity.ok, true, `${file.name}: ${integrity.messages.join("; ")}`);
      }

      // The copy is a real database, not an empty file.
      const db = new DatabaseSync(join(f.backupsDir, "agent-2026-12-01T15-00-00-000Z.sqlite"), {
        readOnly: true,
      });
      try {
        const row = db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number };
        assert.equal(row.n, 3);
      } finally {
        db.close();
      }
    } finally {
      f.cleanup();
    }
  });

  it("skips sources that do not exist instead of failing the whole set", () => {
    const f = fixture();
    try {
      const set = createBackupSet(
        [...f.sources, { label: "absent", path: join(f.dir, "nope.sqlite"), kind: "sqlite" }],
        f.backupsDir,
      );
      assert.equal(set.files.length, 4);
      assert.equal(
        set.files.some((file) => file.name.startsWith("absent-")),
        false,
      );
    } finally {
      f.cleanup();
    }
  });

  it("refuses to record an empty set", () => {
    const f = fixture();
    try {
      assert.throws(
        () =>
          createBackupSet(
            [{ label: "absent", path: join(f.dir, "x.sqlite"), kind: "sqlite" }],
            f.backupsDir,
          ),
        /refusing to record an empty backup set/,
      );
    } finally {
      f.cleanup();
    }
  });

  it("groups files by stamp and prunes whole sets, not individual files", () => {
    const f = fixture();
    try {
      for (const stamp of [
        "2026-12-01T10-00-00-000Z",
        "2026-12-01T11-00-00-000Z",
        "2026-12-01T12-00-00-000Z",
      ]) {
        createBackupSet(f.sources, f.backupsDir, { stamp });
      }
      assert.equal(listBackupSets(f.backupsDir).length, 3);

      const removed = pruneBackupSets(f.backupsDir, 2);
      assert.equal(removed.length, 5, "four files plus the manifest of the pruned set");
      const remaining = listBackupSets(f.backupsDir);
      assert.deepEqual(
        remaining.map((set) => set.stamp),
        ["2026-12-01T12-00-00-000Z", "2026-12-01T11-00-00-000Z"],
      );
      assert.equal(
        readdirSync(f.backupsDir).some((name) => name.includes("10-00-00")),
        false,
        "nothing of the pruned set is left behind",
      );
    } finally {
      f.cleanup();
    }
  });

  it("detects a corrupt database instead of trusting it", () => {
    const f = fixture();
    try {
      const broken = join(f.dir, "broken.sqlite");
      writeFileSync(broken, "this is not a database, it is a sentence");
      const result = checkSqliteIntegrity(broken);
      assert.equal(result.ok, false);
      assert.ok(result.messages.length > 0);
      assert.equal(checkSqliteIntegrity(join(f.dir, "missing.sqlite")).ok, false);
    } finally {
      f.cleanup();
    }
  });

  it("drops a corrupt snapshot rather than keeping it", () => {
    const f = fixture();
    try {
      // A source that is not a valid database cannot produce a valid copy.
      const broken = join(f.dir, "broken.sqlite");
      writeFileSync(broken, "not a database");
      assert.throws(
        () => createBackupSet([{ label: "broken", path: broken, kind: "sqlite" }], f.backupsDir),
        /integrity_check|not a database|file is not a database/i,
      );
      assert.deepEqual(
        readdirSync(f.backupsDir).filter((name) => name.startsWith("broken-")),
        [],
        "a failed snapshot must not survive",
      );
    } finally {
      f.cleanup();
    }
  });
});
