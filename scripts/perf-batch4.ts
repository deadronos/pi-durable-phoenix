/**
 * Measurements for batch 4 (#116, #117).
 *
 * Run it in a checkout of the branch ("after") and again in a checkout of `main` ("before"):
 *
 *   node scripts/perf-batch4.ts            # all probes
 *   node scripts/perf-batch4.ts --json     # machine-readable, for the PR table
 *   PHOENIX_PERF_DB=/path/agent.sqlite node scripts/perf-batch4.ts backup
 *
 * Method: every probe is deterministic work (fixed input sizes, no network), repeated `repeat`
 * times; a probe reports the **median** wall time and, where the point is a stall, the **worst
 * event-loop lag** observed by a 5 ms interval timer. Backups run against a *copy* in a temp dir —
 * never `/app/runtime/data` — and only a database named explicitly in `PHOENIX_PERF_DB` is read at
 * all (via `VACUUM INTO`, so a live WAL database is read consistently rather than torn); otherwise
 * the probe builds a synthetic 60k-row one.
 *
 * A probe whose API does not exist in this checkout prints `n/a` and keeps going, so the same script
 * measures the pre-fix tree.
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";

const repoRoot = resolve(new URL("..", import.meta.url).pathname);

type Sample = { label: string; ms: number; note?: string };

const samples: Sample[] = [];
const rows: Record<string, unknown> = {};

function record(key: string, ms: number, note?: string): void {
  rows[key] = { ms: Math.round(ms * 1000) / 1000, note };
  samples.push({ label: key, ms, note });
}

function median(values: number[]): number {
  const sorted = [...values].toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/** Median wall time of `fn` over `repeat` runs. */
async function timeIt(fn: () => unknown | Promise<unknown>, repeat = 5): Promise<number> {
  const runs: number[] = [];
  for (let i = 0; i < repeat; i++) {
    const started = performance.now();
    await fn();
    runs.push(performance.now() - started);
  }
  return median(runs);
}

/**
 * Wall time of one `fn()` call plus the worst drift a 5 ms timer saw while it ran. A synchronous
 * 300 ms block shows up as ~300 ms of lag; work moved to a worker thread shows ~5 ms.
 */
async function lagWhile(
  fn: () => unknown | Promise<unknown>,
  intervalMs = 5,
): Promise<{ wallMs: number; maxLagMs: number; ticks: number }> {
  let last = performance.now();
  let maxLag = 0;
  let ticks = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    maxLag = Math.max(maxLag, now - last - intervalMs);
    last = now;
    ticks += 1;
  }, intervalMs);
  const started = performance.now();
  try {
    await fn();
    // A *synchronous* block never lets the timer run, so wait for two ticks before reading the
    // drift: the first tick after the block reports the whole stall as its lateness.
    await new Promise((done) => setTimeout(done, intervalMs * 2 + 1));
    const wallMs = performance.now() - started;
    return { wallMs, maxLagMs: Math.round(maxLag * 100) / 100, ticks };
  } finally {
    clearInterval(timer);
  }
}

function makeDb(path: string, rowCount: number): void {
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, text TEXT, pad TEXT)");
  const insert = db.prepare("INSERT INTO messages (text, pad) VALUES (?, ?)");
  const pad = "x".repeat(512);
  db.exec("BEGIN");
  for (let i = 0; i < rowCount; i++) insert.run(`message ${String(i)}`, pad);
  db.exec("COMMIT");
  db.close();
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function probeCron(): Promise<void> {
  const core = await import("../packages/core/src/index.ts");
  const validate = core.validateScheduleExpression;
  const next = core.nextScheduleTimeMs;
  if (typeof validate !== "function" || typeof next !== "function") {
    record("cron.impossibleValidate", Number.NaN, "n/a in this checkout");
    return;
  }

  // The impossible date: "after" rejects it in validation, "before" only noticed after a 527 040
  // iteration minute scan that threw anyway.
  record(
    "cron.impossibleValidate",
    await timeIt(() => {
      try {
        validate("0 0 31 2 *");
      } catch {
        // Expected after the fix.
      }
    }, 20),
    "0 0 31 2 * — no throw means it is still accepted",
  );
  record(
    "cron.impossibleNext",
    await timeIt(() => {
      try {
        next("0 0 31 2 *", Date.now());
      } catch {
        // Expected: either from validation (fixed) or after the scan (broken).
      }
    }, 5),
    "nextScheduleTimeMs on the same expression",
  );

  const common = new Date(2026, 11, 1, 8, 30, 0).getTime();
  record(
    "cron.nextDaily",
    (await timeIt(() => next("0 9 * * *", common), 200)) * 1000,
    "µs per call, 0 9 * * *",
  );
  record(
    "cron.nextLeapDay",
    (await timeIt(() => next("0 0 29 2 *", new Date(2097, 0, 1).getTime()), 100)) * 1000,
    "µs per call, 0 0 29 2 * from 2097 (8-year gap)",
  );
}

async function probeMemory(): Promise<void> {
  const { MemoryManager } = await import("../packages/memory/src/storage.ts");
  const dir = tempDir("phoenix-perf-memory-");
  try {
    const memoryDir = join(dir, "memory");
    mkdirSync(memoryDir, { recursive: true });
    writeFileSync(join(dir, "MEMORY.md"), "# MEMORY.md\n\nDurable notes.\n", "utf8");
    const body = `# Daily\n\n${"- a durable line of notes\n".repeat(40)}`;
    for (let i = 0; i < 40; i++) {
      writeFileSync(join(memoryDir, `2026-01-${String(i + 1).padStart(2, "0")}.md`), body, "utf8");
    }
    const manager = new MemoryManager({
      dataDir: dir,
      memoryDir,
      getLongTermMemoryPath: () => join(dir, "MEMORY.md"),
    });
    try {
      manager.syncIndex(); // first build, not measured
      record(
        "memory.searchWarm",
        (await timeIt(() => manager.search("durable notes", 8), 50)) * 1000,
        "µs per search over 41 unchanged files",
      );
    } finally {
      manager.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function probeDelivery(): Promise<void> {
  const { TelegramDeliveryQueue } = await import("../packages/channel-telegram/src/delivery.ts");
  const dir = tempDir("phoenix-perf-delivery-");
  try {
    let now = 1_700_000_000_000;
    const queue = new TelegramDeliveryQueue(join(dir, "telegram.sqlite"), {
      now: () => now,
    });
    try {
      const total = 2000;
      for (let i = 0; i < total; i++) {
        queue.enqueueMessage(`m${String(i)}`, 10, [`chunk ${String(i)}`]);
        queue.confirmChunk(`m${String(i)}`, 0);
      }
      for (let i = 0; i < 50; i++) queue.enqueueMessage(`p${String(i)}`, 10, ["pending"]);

      record(
        "delivery.pending",
        (await timeIt(() => queue.pending(), 200)) * 1000,
        "µs per 1 s poll with 2050 receipts",
      );

      if (typeof queue.pruneCompleted === "function") {
        now += 8 * 24 * 60 * 60 * 1000; // past the 7-day retention window
        const started = performance.now();
        let drained = 0;
        // Bounded passes, exactly as the poll runs them.
        for (let i = 0; i < 40; i++) drained += queue.pruneCompleted();
        record("delivery.pruneDrain", performance.now() - started, `${String(drained)} receipts`);
      } else {
        record("delivery.pruneDrain", Number.NaN, "n/a — no retention in this checkout");
      }
    } finally {
      queue.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function probeModels(): Promise<void> {
  const { builtinModels } = await import(
    join(repoRoot, "packages/agent/node_modules/@earendil-works/pi-ai/dist/providers/all.js")
  );
  const before = process.memoryUsage().heapUsed;
  record(
    "models.builtin",
    (await timeIt(() => void builtinModels(), 100)) * 1000,
    "µs per builtinModels() call",
  );
  const after = process.memoryUsage().heapUsed;
  record("models.heapDelta", (after - before) / 1024, "KiB retained by 100 calls (rough)");
}

async function probeSkills(): Promise<void> {
  const dir = tempDir("phoenix-perf-skills-");
  try {
    const skillsDir = join(dir, "skills");
    const filler = "Reusable workflow steps and verification notes.\n".repeat(500); // ~25 KB
    for (let i = 0; i < 30; i++) {
      const name = `skill-${String(i).padStart(2, "0")}`;
      mkdirSync(join(skillsDir, name), { recursive: true });
      writeFileSync(join(skillsDir, name, "SKILL.md"), `# ${name}\n\n${filler}\n`, "utf8");
    }
    const { SkillManager } = await import("../packages/agent/src/skills.ts");
    const manager = new SkillManager({
      // list/search/show touch `snapshot()` only.
      harness: { snapshot: async () => ({ usage: {}, drafts: {} }) } as never,
      skillsDir,
    });
    const context = {} as never;
    record(
      "skills.search",
      (await timeIt(() => manager.search("workflow", 5, context), 50)) * 1000,
      "µs per search over 30 × 25 KB SKILL.md",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function probeEsm(): Promise<void> {
  const dir = tempDir("phoenix-perf-esm-");
  try {
    const file = join(dir, "skill.ts");
    // ~2 MB of module-level allocation: what a leaked module graph actually costs.
    writeFileSync(
      file,
      `globalThis.perfEsmEvaluations = (globalThis.perfEsmEvaluations ?? 0) + 1;\nexport const payload = "x".repeat(2_000_000);\nexport default { invoke: () => "ok" };\n`,
      "utf8",
    );
    const { pathToFileURL } = await import("node:url");
    const { fileModuleRevision } = await import("../packages/agent/src/extension-loader.ts");
    const url = pathToFileURL(file);
    const holder = globalThis as unknown as Record<string, number | undefined>;
    globalThis.gc?.();
    const heapBefore = process.memoryUsage().heapUsed;

    // "before" shape: a fresh URL per invocation.
    for (let i = 0; i < 50; i++) {
      const dated = new URL(url.href);
      dated.searchParams.set("skillRevision", String(Date.now() + i));
      await import(dated.href);
    }
    const datedLoads = holder.perfEsmEvaluations ?? 0;
    const heapAfterDated = process.memoryUsage().heapUsed;

    // "after" shape: the file's own revision key.
    const revision = fileModuleRevision(file) ?? "0:0";
    for (let i = 0; i < 50; i++) {
      const keyed = new URL(url.href);
      keyed.searchParams.set("v", revision);
      await import(keyed.href);
    }
    const keyedLoads = holder.perfEsmEvaluations ?? 0;
    const heapAfterKeyed = process.memoryUsage().heapUsed;

    record("esm.dateLoads", 50, `${String(datedLoads)} module evaluations for 50 imports`);
    record(
      "esm.dateHeap",
      (heapAfterDated - heapBefore) / (1024 * 1024),
      "MiB, heapUsed delta without a forced GC — indicative only",
    );
    record("esm.revisionLoads", 50, `${String(keyedLoads - datedLoads)} extra evaluations for 50`);
    record(
      "esm.revisionHeap",
      (heapAfterKeyed - heapAfterDated) / (1024 * 1024),
      "MiB, heapUsed delta without a forced GC — indicative only",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function probeBackup(): Promise<void> {
  const core = await import("../packages/core/src/index.ts");
  const dir = tempDir("phoenix-perf-backup-");
  // No default path: reading production data is an explicit choice (#138 review). `copyFileSync` of a
  // live WAL database misses `-wal`, so it silently measured a torn snapshot whose size depended on
  // whatever production held that day; `VACUUM INTO` reads a consistent database.
  const sourceDb = (process.env.PHOENIX_PERF_DB ?? "").trim();
  try {
    const workDb = join(dir, "agent.sqlite");
    if (sourceDb !== "") {
      const source = new DatabaseSync(sourceDb, { readOnly: true });
      try {
        source.exec(`VACUUM INTO '${workDb.replaceAll("'", "''")}'`);
      } finally {
        source.close();
      }
    } else {
      makeDb(workDb, 60_000);
    }
    const sizeMb = Math.round((statSync(workDb).size / (1024 * 1024)) * 10) / 10;
    const sources = [{ label: "agent", path: workDb, kind: "sqlite" as const }];

    const backupsSync = join(dir, "backups-sync");
    const syncRun = await lagWhile(() => core.createBackupSet(sources, backupsSync, {}));
    record("backup.syncWall", syncRun.wallMs, `${String(sizeMb)} MB, main thread`);
    record("backup.syncLag", syncRun.maxLagMs, "worst event-loop lag during the copy");

    if (typeof core.createBackupSetAsync === "function") {
      const backupsAsync = join(dir, "backups-async");
      const asyncRun = await lagWhile(() =>
        core.createBackupSetAsync(sources, backupsAsync, { retainCount: 2 }),
      );
      record("backup.asyncWall", asyncRun.wallMs, "worker thread");
      record("backup.asyncLag", asyncRun.maxLagMs, "worst event-loop lag during the copy");
      record("backup.asyncTicks", asyncRun.ticks, "5 ms timer ticks observed while copying");
    } else {
      record("backup.asyncLag", Number.NaN, "n/a — no worker path in this checkout");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function probeDeployDiff(): Promise<void> {
  const { diffWorkingTreeVsGit } = await import("../packages/agent/src/deploy-report.ts");
  const packages = ["core", "memory", "agent", "channel-telegram"];
  const rev = await new Promise<string | null>((done) => {
    execFile("git", ["rev-parse", "HEAD~1"], { cwd: repoRoot }, (error, stdout) => {
      done(error === null ? stdout.trim() : null);
    });
  });
  if (rev === null) {
    record("deploy.diffSequential", Number.NaN, "n/a — no git history");
    return;
  }
  const run = (pkg: string) =>
    diffWorkingTreeVsGit({
      repoRoot,
      ref: rev,
      relPath: `packages/${pkg}/src`,
      workRoot: repoRoot,
    });
  const sequential = await timeIt(async () => {
    for (const pkg of packages) await run(pkg);
  }, 3);
  const parallel = await timeIt(async () => {
    await Promise.all(packages.map((pkg) => run(pkg)));
  }, 3);
  record("deploy.diffSequential", sequential, "3 packages, one after another");
  record("deploy.diffParallel", parallel, "3 packages with Promise.all");
}

const probes: Record<string, () => Promise<void>> = {
  cron: probeCron,
  memory: probeMemory,
  delivery: probeDelivery,
  models: probeModels,
  skills: probeSkills,
  esm: probeEsm,
  backup: probeBackup,
  deploy: probeDeployDiff,
};

const requested = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const selected = requested.length > 0 ? requested : Object.keys(probes);
const asJson = process.argv.includes("--json");

for (const name of selected) {
  const probe = probes[name];
  if (probe === undefined) {
    console.error(`Unknown probe "${name}". Known: ${Object.keys(probes).join(", ")}`);
    process.exitCode = 1;
    continue;
  }
  if (!asJson) console.log(`\n## ${name}`);
  try {
    await probe();
  } catch (error) {
    rows[`${name}.error`] = error instanceof Error ? error.message : String(error);
    if (!asJson) console.error(`  ${name} failed:`, error);
  }
  if (!asJson) {
    for (const sample of samples.splice(0)) {
      const value = Number.isNaN(sample.ms) ? "n/a" : sample.ms.toFixed(2);
      console.log(`  ${sample.label.padEnd(24)} ${value.padStart(10)}  ${sample.note ?? ""}`);
    }
  }
}

if (asJson) {
  console.log(JSON.stringify({ node: process.version, repo: repoRoot, rows }, null, 2));
}
