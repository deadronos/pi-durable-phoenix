import assert from "node:assert/strict";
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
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
  options?: { triggerSwapTo?: "blue" | "green" },
): void {
  mkdirSync(join(slotDir, "src"), { recursive: true });
  const swapCode =
    options?.triggerSwapTo !== undefined
      ? `
      const swapMarker = join(dataDir, "did-swap.marker");
      if (!existsSync(swapMarker)) {
        writeFileSync(swapMarker, "1");
        setTimeout(() => {
          writeFileSync(
            join(dataDir, "restart.flag"),
            JSON.stringify({ targetSlot: ${JSON.stringify(options.triggerSwapTo)}, reason: "Test swap", requestedAt: Date.now() }),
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
