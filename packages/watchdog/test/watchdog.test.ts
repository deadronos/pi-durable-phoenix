import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  getWatchdogPaths,
  readJsonIfExists,
  type RollbackNotice,
  type SwapSuccessNotice,
  writeJsonAtomic,
} from "../src/state.ts";
import { WatchdogSupervisor } from "../src/watchdog.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, stepMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

function writeHealthyMockAgent(
  slotDir: string,
  options?: { triggerSwapTo?: "blue" | "green"; restartFlagJson?: string },
): void {
  mkdirSync(join(slotDir, "src"), { recursive: true });
  const flagPayloadExpr =
    options?.restartFlagJson !== undefined
      ? JSON.stringify(options.restartFlagJson)
      : options?.triggerSwapTo !== undefined
        ? `JSON.stringify({ targetSlot: ${JSON.stringify(options.triggerSwapTo)}, reason: "Test swap", requestedAt: Date.now() })`
        : undefined;
  const swapCode =
    flagPayloadExpr !== undefined
      ? `
      const swapMarker = join(dataDir, "did-swap.marker");
      if (!existsSync(swapMarker)) {
        writeFileSync(swapMarker, "1");
        setTimeout(() => {
          writeFileSync(
            join(dataDir, "restart.flag"),
            ${flagPayloadExpr},
          );
          process.exit(42);
        }, 180);
      }
      `
      : "";

  writeFileSync(
    join(slotDir, "src/index.ts"),
    `
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dataDir = process.env.PHOENIX_DATA_DIR!;
const slot = process.env.PHOENIX_SLOT!;
const generation = Number(process.env.PHOENIX_GENERATION!);

const beat = () => {
  const temp = join(dataDir, "heartbeat.tmp");
  writeFileSync(temp, JSON.stringify({ pid: process.pid, slot, generation, ts: Date.now(), status: "ready" }));
  renameSync(temp, join(dataDir, "heartbeat.json"));
};

beat();
const timer = setInterval(beat, 60);
${swapCode}
process.on("SIGTERM", () => {
  clearInterval(timer);
  process.exit(0);
});
`,
  );
}

function writeCrashingMockAgent(slotDir: string): void {
  mkdirSync(join(slotDir, "src"), { recursive: true });
  writeFileSync(
    join(slotDir, "src/index.ts"),
    `
console.error("BOOM: broken self-edit in staging slot!");
process.exit(1);
`,
  );
}

describe("WatchdogSupervisor (Blue/Green Swap & Rollback)", () => {
  it("atomically swaps from blue to green and promotes green to lastKnownGoodSlot", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-wd-swap-"));
    const paths = getWatchdogPaths(runtimeDir);
    writeHealthyMockAgent(paths.blueDir, { triggerSwapTo: "green" });
    writeHealthyMockAgent(paths.greenDir);

    const supervisor = new WatchdogSupervisor({
      runtimeDir,
      bootGraceMs: 1_500,
      heartbeatPollMs: 40,
      heartbeatStaleMs: 1_500,
      silent: true,
    });

    try {
      supervisor.start();

      await waitFor(() => {
        const state = supervisor.getDeployState();
        return state.activeSlot === "green" && state.lastKnownGoodSlot === "green";
      });

      assert.equal(readlinkSync(paths.currentLink), join("slots", "green"));
      const swapNotice = readJsonIfExists<SwapSuccessNotice>(paths.swapSuccessNoticePath);
      assert.equal(swapNotice?.slot, "green");
      assert.equal(swapNotice?.reason, "Test swap");
    } finally {
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("rolls back instantly to blue and writes rollback-notice.json when green crashes on boot", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-wd-rollback-"));
    const paths = getWatchdogPaths(runtimeDir);
    writeHealthyMockAgent(paths.blueDir, { triggerSwapTo: "green" });
    writeCrashingMockAgent(paths.greenDir);

    const supervisor = new WatchdogSupervisor({
      runtimeDir,
      bootGraceMs: 800,
      heartbeatPollMs: 40,
      heartbeatStaleMs: 1_500,
      silent: true,
    });

    try {
      supervisor.start();

      await waitFor(() => existsSync(paths.rollbackNoticePath));
      await waitFor(() => {
        const state = supervisor.getDeployState();
        return state.activeSlot === "blue" && state.generation >= 3;
      });

      assert.equal(readlinkSync(paths.currentLink), join("slots", "blue"));

      const notice = readJsonIfExists<RollbackNotice>(paths.rollbackNoticePath);
      assert.equal(notice?.failedSlot, "green");
      assert.equal(notice?.restoredSlot, "blue");
      assert.equal(existsSync(paths.swapSuccessNoticePath), false);

      const crashLog = readFileSync(paths.lastCrashLogPath, "utf8");
      assert.match(crashLog, /BOOM: broken self-edit in staging slot!/);
      // #118: captured crashes are cached, so the snapshot subscribers read has the same text.
      assert.match(supervisor.getSnapshot().lastCrashLog ?? "", /BOOM: broken self-edit/);
    } finally {
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("rolls back if a swapped slot hangs without emitting a heartbeat", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-wd-timeout-"));
    const paths = getWatchdogPaths(runtimeDir);
    writeHealthyMockAgent(paths.blueDir, { triggerSwapTo: "green" });

    // Green hangs forever without writing heartbeat.json
    mkdirSync(join(paths.greenDir, "src"), { recursive: true });
    writeFileSync(join(paths.greenDir, "src/index.ts"), `setInterval(() => {}, 10_000);\n`);

    // Seed initial state explicitly to be sure
    writeJsonAtomic(paths.deployStatePath, {
      activeSlot: "blue",
      lastKnownGoodSlot: "blue",
      generation: 1,
      updatedAt: Date.now(),
    });

    const supervisor = new WatchdogSupervisor({
      runtimeDir,
      bootGraceMs: 400,
      heartbeatPollMs: 40,
      heartbeatStaleMs: 1_500,
      silent: true,
    });

    try {
      supervisor.start();

      await waitFor(() => existsSync(paths.rollbackNoticePath));
      await waitFor(
        () =>
          supervisor.getDeployState().activeSlot === "blue" &&
          supervisor.getDeployState().generation >= 3,
      );

      const crashLog = readFileSync(paths.lastCrashLogPath, "utf8");
      assert.match(crashLog, /Boot grace timeout/);
    } finally {
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

describe("Crash-log caching (#118)", () => {
  it("serves last-crash.log from cache until its mtime or size changes", () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-wd-crashlog-"));
    const paths = getWatchdogPaths(runtimeDir);
    const supervisor = new WatchdogSupervisor({ runtimeDir, silent: true });
    try {
      assert.equal(supervisor.getSnapshot().lastCrashLog, null);

      writeFileSync(paths.lastCrashLogPath, "first crash\n", "utf8");
      assert.equal(supervisor.getSnapshot().lastCrashLog, "first crash\n");

      // Same size, restored mtime, different bytes: only a cache can still return the first text, so
      // this is what proves `getSnapshot()` is not hitting the disk on every call. (`utimes` truncates
      // the sub-millisecond fraction, which is why the cache compares mtime with a 2 ms tolerance.)
      const before = statSync(paths.lastCrashLogPath);
      writeFileSync(paths.lastCrashLogPath, "SECONDcrash\n", "utf8");
      utimesSync(paths.lastCrashLogPath, before.atime, before.mtime);
      assert.equal(supervisor.getSnapshot().lastCrashLog, "first crash\n");

      // Same length again, but this time with a genuinely newer mtime: that is the signal the cache
      // keys on, so the new bytes must win without the size changing.
      const bumped = new Date(before.mtime.getTime() + 5_000);
      writeFileSync(paths.lastCrashLogPath, "F1rst crash\n", "utf8");
      utimesSync(paths.lastCrashLogPath, bumped, bumped);
      assert.equal(supervisor.getSnapshot().lastCrashLog, "F1rst crash\n");

      // A real rewrite changes the size (or the mtime) and is picked up.
      writeFileSync(paths.lastCrashLogPath, "third crash, longer\n", "utf8");
      assert.equal(supervisor.getSnapshot().lastCrashLog, "third crash, longer\n");

      // Deleting the file clears the cache instead of resurrecting stale text.
      rmSync(paths.lastCrashLogPath);
      assert.equal(supervisor.getSnapshot().lastCrashLog, null);
      writeFileSync(paths.lastCrashLogPath, "after delete\n", "utf8");
      assert.equal(supervisor.getSnapshot().lastCrashLog, "after delete\n");
    } finally {
      supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

describe("WatchdogSupervisor error handling (#245)", () => {
  it("rolls back cleanly when spawning the target swap slot emits a ChildProcess error", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-wd-spawn-rollback-"));
    const paths = getWatchdogPaths(runtimeDir);
    // Blue is healthy and triggers swap to green, but slots/green does not exist -> ENOENT on spawn cwd.
    writeHealthyMockAgent(paths.blueDir, { triggerSwapTo: "green" });

    const supervisor = new WatchdogSupervisor({
      runtimeDir,
      bootGraceMs: 1_500,
      heartbeatPollMs: 40,
      heartbeatStaleMs: 1_500,
      silent: true,
    });

    try {
      supervisor.start();

      await waitFor(() => existsSync(paths.rollbackNoticePath));
      await waitFor(() => {
        const state = supervisor.getDeployState();
        return state.activeSlot === "blue" && state.generation >= 3;
      });

      const notice = readJsonIfExists<RollbackNotice>(paths.rollbackNoticePath);
      assert.equal(notice?.failedSlot, "green");
      assert.equal(notice?.restoredSlot, "blue");
      assert.match(notice?.reason ?? "", /spawn error:/);

      const crashLog = readFileSync(paths.lastCrashLogPath, "utf8");
      assert.match(crashLog, /\[watchdog\] Spawn error:/);
    } finally {
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("records crash and backs off when spawning the active slot emits a ChildProcess error", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-wd-spawn-err-"));
    const paths = getWatchdogPaths(runtimeDir);
    // Neither slot dir exists -> dangling `current` symlink -> spawn emits ENOENT.
    const supervisor = new WatchdogSupervisor({
      runtimeDir,
      initialBackoffMs: 60,
      maxBackoffMs: 120,
      silent: true,
    });

    try {
      supervisor.start();

      await waitFor(() => supervisor.getSnapshot().process.consecutiveCrashes >= 1);
      const crashLog = readFileSync(paths.lastCrashLogPath, "utf8");
      assert.match(crashLog, /\[watchdog\] Spawn error:/);
    } finally {
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("ignores malformed restart.flag payloads on SWAP_EXIT_CODE instead of calling executeSwap", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-wd-bad-flag-"));
    const paths = getWatchdogPaths(runtimeDir);
    writeHealthyMockAgent(paths.blueDir, {
      restartFlagJson: JSON.stringify({
        targetSlot: "invalid-slot",
        reason: 123,
        requestedAt: Date.now(),
      }),
    });
    writeHealthyMockAgent(paths.greenDir);

    const supervisor = new WatchdogSupervisor({
      runtimeDir,
      bootGraceMs: 1_500,
      heartbeatPollMs: 40,
      heartbeatStaleMs: 1_500,
      initialBackoffMs: 40,
      maxBackoffMs: 80,
      silent: true,
    });

    try {
      supervisor.start();

      await waitFor(
        () =>
          supervisor.getSnapshot().process.healthy &&
          supervisor.getDeployState().generation >= 2 &&
          supervisor
            .getSnapshot()
            .recentLogs.some((line) => line.includes("Ignoring malformed restart.flag payload")),
      );

      assert.equal(supervisor.getDeployState().activeSlot, "blue");
      assert.equal(existsSync(paths.restartFlagPath), false);
      assert.equal(existsSync(paths.swapSuccessNoticePath), false);
    } finally {
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("logs dashboard.start() failure and exits cleanly when dashboard port is already in use", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-wd-dash-bind-"));
    const paths = getWatchdogPaths(runtimeDir);
    for (const slotDir of [paths.blueDir, paths.greenDir]) {
      mkdirSync(join(slotDir, "packages/agent/src"), { recursive: true });
      writeFileSync(join(slotDir, ".seeded"), "1");
      writeFileSync(
        join(slotDir, "packages/agent/src/index.ts"),
        `process.on("SIGTERM", () => process.exit(0));\nsetInterval(() => {}, 10_000);\n`,
      );
    }

    const blocker = createServer((_req, res) => res.end("busy"));
    await new Promise<void>((resolveListen) => {
      blocker.listen(0, "127.0.0.1", () => resolveListen());
    });

    try {
      const { port } = blocker.address() as AddressInfo;
      const watchdogEntry = resolve(dirname(fileURLToPath(import.meta.url)), "../src/watchdog.ts");

      const result = await new Promise<{ code: number | null; stderr: string }>(
        (resolveProc, rejectProc) => {
          const proc = spawn(process.execPath, [watchdogEntry], {
            env: {
              ...process.env,
              PHOENIX_RUNTIME_DIR: runtimeDir,
              PHOENIX_DASHBOARD_HOST: "127.0.0.1",
              PHOENIX_DASHBOARD_PORT: String(port),
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stderr = "";
          const timer = setTimeout(() => {
            proc.kill("SIGKILL");
            rejectProc(new Error(`watchdog.ts did not exit on bind failure. stderr=${stderr}`));
          }, 5_000);
          proc.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          proc.once("exit", (code) => {
            clearTimeout(timer);
            resolveProc({ code, stderr });
          });
        },
      );

      assert.equal(result.code, 1);
      assert.match(result.stderr, /\[watchdog\] Dashboard failed to start:/);
      assert.equal(result.stderr.includes("UnhandledPromiseRejection"), false);
    } finally {
      await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()));
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
