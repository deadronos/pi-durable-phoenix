import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { createWatchdogSqliteBackup, listWatchdogBackups } from "../src/audit-backups.ts";
import { getWatchdogPaths, loadOrInitDeployState } from "../src/state.ts";

function makeDb(path: string, rows: number): void {
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, text TEXT)");
  const insert = db.prepare("INSERT INTO messages (text) VALUES (?)");
  for (let i = 0; i < rows; i++) insert.run(`m${String(i)}`);
  db.close();
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-wd-backup-"));
  const paths = getWatchdogPaths(dir);
  mkdirSync(paths.dataDir, { recursive: true });
  const dataDir = paths.dataDir;
  const runtimeDir = dir;
  const backupsDir = join(runtimeDir, "backups");
  return {
    dir,
    paths,
    dataDir,
    runtimeDir,
    backupsDir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("dashboard backups are sets, not single files (#92)", () => {
  it("snapshots every database plus the config, with a manifest", () => {
    const f = fixture();
    try {
      makeDb(join(f.dataDir, "agent.sqlite"), 3);
      makeDb(join(f.dataDir, "memory.sqlite"), 2);
      makeDb(join(f.dataDir, "telegram.sqlite"), 1);
      writeFileSync(join(f.dataDir, "phoenix.config.json"), '{"version":1}\n');

      const entry = createWatchdogSqliteBackup(f.dataDir, f.runtimeDir, 7);
      assert.match(entry.name, /^agent-.*\.sqlite$/);

      const names = readdirSync(f.backupsDir);
      for (const prefix of ["agent-", "memory-", "telegram-", "config-", "backup-"]) {
        assert.equal(
          names.some((name) => name.startsWith(prefix)),
          true,
          `a set must contain ${prefix}…`,
        );
      }
      assert.equal(entry.files, undefined, "create() returns the primary file entry");
      const listed = listWatchdogBackups(f.runtimeDir);
      assert.equal(listed.length, 1, "one row per set, not one per file");
      assert.equal(listed[0]?.files, 4);
      assert.equal(listed[0]?.name, entry.name);
      assert.ok((listed[0]?.sizeBytes ?? 0) > entry.sizeBytes, "size covers the whole set");
    } finally {
      f.cleanup();
    }
  });

  it("prunes whole sets, never individual members", () => {
    const f = fixture();
    try {
      makeDb(join(f.dataDir, "agent.sqlite"), 1);
      makeDb(join(f.dataDir, "memory.sqlite"), 1);
      createWatchdogSqliteBackup(f.dataDir, f.runtimeDir, 1);
      const firstSet = readdirSync(f.backupsDir).filter((n) => n.endsWith(".sqlite"));
      assert.equal(firstSet.length, 2, "agent + memory");

      // A second set with retainCount 1 must remove the first set completely.
      const wait = Date.now() + 5;
      while (Date.now() < wait) {
        // keep the stamp distinct
      }
      createWatchdogSqliteBackup(f.dataDir, f.runtimeDir, 1);
      const remaining = readdirSync(f.backupsDir);
      const sets = listWatchdogBackups(f.runtimeDir);
      assert.equal(sets.length, 1);
      const keptStamp = /^agent-(.+)\.sqlite$/.exec(sets[0]?.name ?? "")?.[1] ?? "";
      assert.ok(keptStamp.length > 0);
      for (const name of remaining) {
        if (name === "backup-") continue;
        if (!name.endsWith(".sqlite") && !name.endsWith(".json")) continue;
        if (name.startsWith("backup-") && name.includes(keptStamp)) continue;
        assert.equal(
          name.includes(keptStamp),
          true,
          `leftover file from a pruned set: ${name} (would mean a set was split)`,
        );
      }
    } finally {
      f.cleanup();
    }
  });

  it("refuses to back up when agent.sqlite is absent", () => {
    const f = fixture();
    try {
      assert.throws(
        () => createWatchdogSqliteBackup(f.dataDir, f.runtimeDir, 7),
        /agent\.sqlite does not exist/,
      );
    } finally {
      f.cleanup();
    }
  });
});

describe("deploy state is validated, not trusted (#92)", () => {
  it("recovers a malformed deploy-state.json from the current symlink", async () => {
    const f = fixture();
    try {
      mkdirSync(f.paths.slotsDir, { recursive: true });
      mkdirSync(join(f.paths.slotsDir, "green"), { recursive: true });
      symlinkSync(join(f.paths.slotsDir, "green"), f.paths.currentLink);
      // Truncated JSON: previously this silently became "blue is active, generation 1".
      writeFileSync(f.paths.deployStatePath, '{"activeSlot":"blue","lastKnownGoodSlot":"blu');

      const state = loadOrInitDeployState(f.paths);
      assert.equal(state.activeSlot, "green", "the symlink is the source of truth");
      assert.equal(state.lastKnownGoodSlot, "green");
      const persisted = JSON.parse(readFileSync(f.paths.deployStatePath, "utf8")) as {
        activeSlot: string;
      };
      assert.equal(persisted.activeSlot, "green");
    } finally {
      f.cleanup();
    }
  });

  it("keeps a valid state untouched and rejects a wrong-typed one", () => {
    const f = fixture();
    try {
      writeFileSync(
        f.paths.deployStatePath,
        JSON.stringify({
          activeSlot: "green",
          lastKnownGoodSlot: "blue",
          generation: 42,
          updatedAt: 1,
        }),
      );
      const kept = loadOrInitDeployState(f.paths);
      assert.equal(kept.generation, 42);
      assert.equal(kept.activeSlot, "green");

      // Right shape, wrong types: not trustworthy.
      writeFileSync(
        f.paths.deployStatePath,
        JSON.stringify({ activeSlot: "purple", lastKnownGoodSlot: "blue", generation: "7" }),
      );
      const recovered = loadOrInitDeployState(f.paths);
      assert.equal(recovered.generation, 1);
      assert.equal(existsSync(f.paths.deployStatePath), true);
    } finally {
      f.cleanup();
    }
  });
});
