import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  checkSqliteIntegrity,
  createBackupSet,
  createBackupSetAsync,
  createSqliteBackup,
  type BackupSource,
  listBackupSets,
  pruneBackupSets,
} from "@pi-phoenix/backups";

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
        "2026-12-01T10-00-00Z",
        "2026-12-01T11-00-00-000Z",
        "2026-12-01T12-00-00-000Z",
      ]) {
        createBackupSet(f.sources, f.backupsDir, { stamp });
      }
      assert.deepEqual(
        listBackupSets(f.backupsDir).map((set) => set.stamp),
        ["2026-12-01T12-00-00-000Z", "2026-12-01T11-00-00-000Z", "2026-12-01T10-00-00Z"],
      );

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
  // #116: `stampOf()` excluded `-` from the label class, but `createSqliteBackup()` keeps `-` and
  // `_` in a label. A hyphenated label therefore produced a file no set could see: it was listed by
  // `listBackups()` and never by `listBackupSets()`, so retention never deleted it.
  it("lists and prunes a set whose label contains a hyphen", () => {
    const f = fixture();
    try {
      const set = createBackupSet(
        [
          { label: "pre-pr49", path: join(f.dir, "agent.sqlite"), kind: "sqlite" },
          { label: "pre-rebuild", path: join(f.dir, "phoenix.config.json"), kind: "file" },
        ],
        f.backupsDir,
        { stamp: "2026-12-01T13-00-00-000Z" },
      );
      assert.equal(set.files.length, 2);

      const sets = listBackupSets(f.backupsDir);
      assert.equal(sets.length, 1);
      assert.equal(sets[0]?.stamp, "2026-12-01T13-00-00-000Z");
      assert.equal(sets[0]?.files.length, 2);

      // Retention by set must reach it too.
      const removed = pruneBackupSets(f.backupsDir, 1);
      assert.deepEqual(removed, [], "the only set is the newest and stays");
      createBackupSet(f.sources, f.backupsDir, { stamp: "2026-12-01T14-00-00-000Z" });
      const afterPrune = pruneBackupSets(f.backupsDir, 1);
      assert.ok(afterPrune.some((name) => name.startsWith("pre-pr49-")));
      assert.equal(listBackupSets(f.backupsDir).length, 1);
    } finally {
      f.cleanup();
    }
  });

  // #116: the copy is verified once. `createSqliteBackup()` owns the check; the set builder used to
  // run a second `PRAGMA integrity_check` on the same file it had just produced.
  it("runs integrity_check exactly once per database", () => {
    const f = fixture();
    try {
      const verified: string[] = [];
      createBackupSet(f.sources, f.backupsDir, {
        stamp: "2026-12-01T15-30-00-000Z",
        verify: (dbPath) => {
          verified.push(dbPath);
          return { ok: true, messages: ["ok"] };
        },
      });
      assert.equal(verified.length, 3, "agent, memory and telegram — one check each");
      assert.equal(new Set(verified).size, 3, "no database verified twice");
      assert.deepEqual(
        verified.map((p) => p.split("/").at(-1)?.split("-")[0]),
        ["agent", "memory", "telegram"],
      );
    } finally {
      f.cleanup();
    }
  });

  // #116: a set that fails halfway left the files it had already copied behind. They were invisible
  // to `listBackupSets()` (no manifest), so nothing ever deleted them.
  it("removes the files it already copied when the set fails", () => {
    const f = fixture();
    try {
      const broken = join(f.dir, "broken.sqlite");
      writeFileSync(broken, "not a database");
      assert.throws(() =>
        createBackupSet(
          [
            { label: "agent", path: join(f.dir, "agent.sqlite"), kind: "sqlite" },
            { label: "broken", path: broken, kind: "sqlite" },
          ],
          f.backupsDir,
          { stamp: "2026-12-01T16-00-00-000Z" },
        ),
      );
      assert.deepEqual(
        readdirSync(f.backupsDir),
        [],
        "no orphaned copy and no manifest for a set that never completed",
      );
    } finally {
      f.cleanup();
    }
  });

  // #116 (P1): a worker killed mid-copy — container stop, OOM, `SIGKILL` on restart — used to leave
  // final-named member files and no manifest. `listBackupSets()` inferred a set from filenames alone,
  // so that orphan was listed as a complete set, consumed a retention slot and made `backupStatus()`
  // report "1 set, 0 h old" for a backup that may have lost `memory.sqlite`.
  it("does not list, retain or report a set whose manifest never landed", () => {
    const f = fixture();
    try {
      const set = createBackupSet(f.sources, f.backupsDir, { stamp: "2026-12-01T19-00-00-000Z" });
      assert.equal(listBackupSets(f.backupsDir).length, 1);

      // Exactly what a killed worker leaves: the members, no manifest.
      rmSync(set.manifestPath);
      assert.equal(listBackupSets(f.backupsDir).length, 0, "a manifest is what makes a set");
      assert.deepEqual(
        pruneBackupSets(f.backupsDir, 1),
        [],
        "an orphan is not a set, so retention neither counts nor evicts it",
      );

      // A `.tmp-<pid>` copy is invisible to every reader, including `stampOf()`.
      writeFileSync(join(f.backupsDir, "agent-2026-12-01T20-00-00-000Z.sqlite.tmp-999"), "x");
      assert.equal(listBackupSets(f.backupsDir).length, 0);

      // …and both leftovers are garbage-collected once they are old enough that no live writer can
      // still own them, so they cannot squat in the directory forever either.
      const old = Date.now() - 2 * 60 * 60 * 1000;
      for (const name of readdirSync(f.backupsDir)) {
        utimesSync(join(f.backupsDir, name), new Date(old), new Date(old));
      }
      const removed = pruneBackupSets(f.backupsDir, 7);
      assert.equal(removed.length, 5, "four orphaned members and the stale temp copy");
      assert.deepEqual(readdirSync(f.backupsDir), []);
    } finally {
      f.cleanup();
    }
  });

  // #116 (P1): the copy is temporary until the whole set exists, so a failure midway leaves nothing
  // that a reader could mistake for a set.
  it("keeps every member under a temporary name until the set is complete", () => {
    const f = fixture();
    try {
      const seen: string[] = [];
      createBackupSet(f.sources, f.backupsDir, {
        stamp: "2026-12-01T21-00-00-000Z",
        verify: (dbPath) => {
          seen.push(basename(dbPath));
          return { ok: true, messages: ["ok"] };
        },
      });
      const tempRe = new RegExp(
        `^(agent|memory|telegram)-2026-12-01T21-00-00-000Z\\.sqlite(\\.tmp-${String(process.pid)}-[0-9a-f-]{36})$`,
      );
      const suffixes = new Set<string>();
      const prefixes: string[] = [];
      for (const name of seen) {
        const match = tempRe.exec(name);
        assert.ok(match !== null, `expected per-run temp filename, got: ${name}`);
        prefixes.push(match[1] ?? "");
        suffixes.add(match[2] ?? "");
      }
      assert.deepEqual(prefixes, ["agent", "memory", "telegram"]);
      assert.equal(suffixes.size, 1, "every member in one set shares one temp suffix");
      assert.deepEqual(
        readdirSync(f.backupsDir).filter((name) => name.includes(".tmp-")),
        [],
        "no temporary file survives a completed set",
      );
      assert.equal(listBackupSets(f.backupsDir).length, 1);
    } finally {
      f.cleanup();
    }
  });

  it("produces a coherent set on a worker thread", async () => {
    const f = fixture();
    try {
      const run = await createBackupSetAsync(f.sources, f.backupsDir, {
        stamp: "2026-12-01T17-00-00-000Z",
        retainCount: 1,
      });
      assert.equal(run.mode, "worker");
      assert.equal(run.set.stamp, "2026-12-01T17-00-00-000Z");
      assert.equal(run.set.files.length, 4);
      assert.deepEqual(run.pruned, []);
      // Same semantics as the synchronous path: the manifest is on disk and the agent copy verifies.
      assert.equal(existsSync(run.set.manifestPath), true);
      const agentCopy = run.set.files.find((file) => file.name.startsWith("agent-"));
      assert.ok(agentCopy !== undefined);
      assert.equal(checkSqliteIntegrity(agentCopy.path).ok, true);
      assert.equal(listBackupSets(f.backupsDir).length, 1);

      const second = await createBackupSetAsync(f.sources, f.backupsDir, {
        stamp: "2026-12-01T18-00-00-000Z",
        retainCount: 1,
      });
      assert.equal(second.pruned.length, 5, "the older set's four files plus its manifest");
      assert.deepEqual(
        listBackupSets(f.backupsDir).map((set) => set.stamp),
        ["2026-12-01T18-00-00-000Z"],
      );
    } finally {
      f.cleanup();
    }
  });

  // #241: unsanitized options.stamp allowed path traversal out of backupsDir and SQL injection in VACUUM INTO.
  it("rejects unsupported stamps before creating backup files", async () => {
    const f = fixture();
    try {
      const agentDb = join(f.dir, "agent.sqlite");
      const badStamps = [
        "../evil",
        "../../escape",
        "a/b",
        "a\\b",
        "..\\evil",
        "foo..bar",
        "2026-12-01T15:00:00Z",
        "foo'bar",
        "foo bar",
        "manual_1",
        "2026-12-01T15-00-00-000Z-extra",
        "",
      ];
      for (const stamp of badStamps) {
        assert.throws(
          () => createSqliteBackup(agentDb, f.backupsDir, "agent", { stamp }),
          /Invalid backup stamp/,
          `createSqliteBackup must reject stamp ${JSON.stringify(stamp)}`,
        );
        assert.throws(
          () => createBackupSet(f.sources, f.backupsDir, { stamp }),
          /Invalid backup stamp/,
          `createBackupSet must reject stamp ${JSON.stringify(stamp)}`,
        );
        await assert.rejects(
          () => createBackupSetAsync(f.sources, f.backupsDir, { stamp }),
          /Invalid backup stamp/,
          `createBackupSetAsync must reject stamp ${JSON.stringify(stamp)}`,
        );
      }
      assert.equal(existsSync(f.backupsDir), false, "rejected stamps must not create backupsDir");
      assert.equal(existsSync(join(f.dir, "agent-..")), false);
      assert.equal(existsSync(join(f.dir, "evil.sqlite")), false);
    } finally {
      f.cleanup();
    }
  });

  it("preserves a published set when a same-stamp retry fails", () => {
    const f = fixture();
    try {
      const stamp = "2026-12-04T11-00-00-000Z";
      const set = createBackupSet(f.sources, f.backupsDir, { stamp });
      const contents = new Map(
        [set.manifestPath, ...set.files.map(({ path }) => path)].map((path) => [
          path,
          readFileSync(path),
        ]),
      );
      let checks = 0;
      assert.throws(
        () =>
          createBackupSet(f.sources, f.backupsDir, {
            stamp,
            verify: (path) =>
              ++checks === 2 ? { ok: false, messages: ["failed"] } : checkSqliteIntegrity(path),
          }),
        /already published|failed integrity_check/,
      );
      for (const [path, original] of contents) {
        assert.deepEqual(readFileSync(path), original);
      }
      assert.equal(checks, 0, "a published stamp is rejected before copying");
      assert.deepEqual(
        readdirSync(f.backupsDir).toSorted(),
        [...contents.keys()].map((path) => basename(path)).toSorted(),
      );
    } finally {
      f.cleanup();
    }
  });

  it("preserves an existing member when publication fails partway", () => {
    const f = fixture();
    try {
      const stamp = "2026-12-04T11-30-00-000Z";
      const published = createBackupSet(f.sources, f.backupsDir, { stamp });
      rmSync(published.manifestPath);
      for (const file of published.files.filter(({ name }) => !name.startsWith("memory-"))) {
        rmSync(file.path);
      }
      const existing = join(f.backupsDir, `memory-${stamp}.sqlite`);
      const original = readFileSync(existing);
      assert.throws(() => createBackupSet(f.sources, f.backupsDir, { stamp }), /EEXIST/);
      assert.deepEqual(readdirSync(f.backupsDir), [basename(existing)]);
      assert.deepEqual(readFileSync(existing), original);
    } finally {
      f.cleanup();
    }
  });

  it("publishes exactly one coherent set across concurrent workers with the same stamp", async () => {
    const f = fixture();
    try {
      const stamp = "2026-12-04T12-00-00-000Z";
      const attempts = [1, 2, 3, 4].map((writer) => {
        const path = join(f.dir, `writer-${writer}.json`);
        writeFileSync(path, JSON.stringify({ writer, payload: "x".repeat(writer) }));
        const inputs: BackupSource[] = [
          ...f.sources.filter(({ kind }) => kind === "sqlite"),
          { label: `writer-${writer}`, path, kind: "file" },
        ];
        return createBackupSetAsync(inputs, f.backupsDir, { stamp });
      });
      const results = await Promise.allSettled(attempts);
      const successes = results.filter((result) => result.status === "fulfilled");
      assert.equal(successes.length, 1);
      const winner = successes[0]?.value;
      assert.ok(winner);
      for (const result of results.filter((attempt) => attempt.status === "rejected")) {
        assert.match(String(result.reason), /already published|being written/);
      }

      const [set, ...others] = listBackupSets(f.backupsDir);
      assert.deepEqual(others, []);
      assert.ok(set);
      assert.equal(set.stamp, stamp);
      const manifest: { files: Array<{ name: string; sizeBytes: number }> } = JSON.parse(
        readFileSync(set.manifestPath, "utf8"),
      );
      const members = set.files.map(({ name, sizeBytes }) => ({ name, sizeBytes }));
      assert.deepEqual(
        manifest.files
          .map(({ name, sizeBytes }) => ({ name, sizeBytes }))
          .toSorted((a, b) => a.name.localeCompare(b.name)),
        members,
      );
      assert.deepEqual(
        readdirSync(f.backupsDir).toSorted(),
        [basename(set.manifestPath), ...winner.set.files.map(({ name }) => name)].toSorted(),
      );
      for (const file of set.files.filter(({ name }) => name.endsWith(".sqlite"))) {
        assert.equal(checkSqliteIntegrity(file.path).ok, true, `${file.name} should be valid`);
      }
    } finally {
      f.cleanup();
    }
  });
});
