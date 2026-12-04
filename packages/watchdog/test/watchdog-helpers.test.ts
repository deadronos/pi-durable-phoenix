import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  type DeployState,
  getWatchdogPaths,
  type HeartbeatPayload,
  isValidRestartFlag,
  readJsonIfExists,
  type RollbackNotice,
  type SwapSuccessNotice,
} from "../src/state.ts";
import { WatchdogLogStore } from "../src/watchdog-logs.ts";
import { isHeartbeatFresh, resolveSlotEntrypoint } from "../src/watchdog-process.ts";
import {
  commitHealthyBoot,
  commitNextGeneration,
  commitRollbackTransition,
  commitSwapTransition,
  computeRestartBackoffMs,
  resolveRollbackTarget,
} from "../src/watchdog-transitions.ts";

function fakeChild(overrides?: Partial<ChildProcess>): ChildProcess {
  return {
    pid: 4242,
    exitCode: null,
    signalCode: null,
    ...overrides,
  } as unknown as ChildProcess;
}

describe("isHeartbeatFresh", () => {
  const baseHb: HeartbeatPayload = {
    pid: 4242,
    slot: "blue",
    generation: 3,
    ts: 10_000,
    status: "ready",
  };

  it("accepts a matching, non-stale ready heartbeat within [childStartedAt, now]", () => {
    assert.equal(
      isHeartbeatFresh({
        child: fakeChild(),
        childStartedAt: 9_000,
        activeSlot: "blue",
        generation: 3,
        heartbeat: baseHb,
        heartbeatStaleMs: 5_000,
        now: 12_000,
      }),
      true,
    );
  });

  it("rejects exited, mismatched, future, pre-boot, or stale heartbeats", () => {
    const cases: Array<[string, Partial<Parameters<typeof isHeartbeatFresh>[0]>]> = [
      ["missing child", { child: undefined }],
      ["exited child", { child: fakeChild({ exitCode: 0 }) }],
      ["signaled child", { child: fakeChild({ signalCode: "SIGTERM" }) }],
      ["null childStartedAt", { childStartedAt: null }],
      ["missing heartbeat", { heartbeat: undefined }],
      ["non-ready status", { heartbeat: { ...baseHb, status: "starting" as "ready" } }],
      ["pid mismatch", { heartbeat: { ...baseHb, pid: 9999 } }],
      ["slot mismatch", { activeSlot: "green" }],
      ["generation mismatch", { generation: 4 }],
      ["heartbeat before childStartedAt", { childStartedAt: 10_001 }],
      ["heartbeat in the future", { now: 9_999 }],
      ["stale heartbeat", { now: 15_001 }],
    ];

    for (const [label, patch] of cases) {
      assert.equal(
        isHeartbeatFresh({
          child: fakeChild(),
          childStartedAt: 9_000,
          activeSlot: "blue",
          generation: 3,
          heartbeat: baseHb,
          heartbeatStaleMs: 5_000,
          now: 12_000,
          ...patch,
        }),
        false,
        `expected false for ${label}`,
      );
    }
  });
});

describe("resolveSlotEntrypoint", () => {
  it("prefers configured entrypoint, then packages/agent/src/index.ts, then src/index.ts", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-wd-entry-"));
    try {
      assert.equal(resolveSlotEntrypoint(dir, "custom/entry.ts"), "src/index.ts");

      mkdirSync(join(dir, "packages/agent/src"), { recursive: true });
      writeFileSync(join(dir, "packages/agent/src/index.ts"), "");
      assert.equal(resolveSlotEntrypoint(dir, "custom/entry.ts"), "packages/agent/src/index.ts");

      mkdirSync(join(dir, "custom"), { recursive: true });
      writeFileSync(join(dir, "custom/entry.ts"), "");
      assert.equal(resolveSlotEntrypoint(dir, "custom/entry.ts"), "custom/entry.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("WatchdogLogStore", () => {
  it("bounds recentLogs and logBuffer, resets buffer on respawn, and captures crash log", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-wd-logs-"));
    try {
      const crashLogPath = join(dir, "last-crash.log");
      const emitted: string[] = [];
      const store = new WatchdogLogStore({
        lastCrashLogPath: crashLogPath,
        onLog: (line) => emitted.push(line),
      });

      for (let i = 0; i < 210; i += 1) {
        store.pushLines(`line-${i}`);
      }
      assert.equal(store.getRecentLogs().length, 200);
      assert.equal(store.getRecentLogs()[0], "line-10");
      assert.equal(emitted.length, 210);

      store.appendOutput("x".repeat(25_000));
      store.captureCrashLog("[CRASH]");
      const captured = readFileSync(crashLogPath, "utf8");
      assert.match(captured, /^\[CRASH\]/);
      assert.ok(captured.length < 24_200);
      assert.equal(store.readLastCrashLog()?.length, 8_000);

      store.resetBuffer();
      store.captureCrashLog("[EMPTY]");
      assert.match(readFileSync(crashLogPath, "utf8"), /\(no output captured\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("watchdog transitions", () => {
  it("computes bounded exponential backoff and rollback targets", () => {
    assert.equal(computeRestartBackoffMs(1, 1_000, 30_000), 1_000);
    assert.equal(computeRestartBackoffMs(2, 1_000, 30_000), 2_000);
    assert.equal(computeRestartBackoffMs(10, 1_000, 30_000), 30_000);

    const state: DeployState = {
      activeSlot: "green",
      lastKnownGoodSlot: "blue",
      generation: 2,
      updatedAt: 100,
    };
    assert.equal(resolveRollbackTarget(state, "green"), "blue");
    assert.equal(resolveRollbackTarget(state, "blue"), "green");
  });

  it("commits swap, healthy boot promotion, next generation, and rollback atomically", () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-wd-trans-"));
    try {
      const paths = getWatchdogPaths(runtimeDir);
      mkdirSync(paths.dataDir, { recursive: true });
      const logs: string[] = [];
      const log = (msg: string) => logs.push(msg);

      const initial: DeployState = {
        activeSlot: "blue",
        lastKnownGoodSlot: "blue",
        generation: 1,
        updatedAt: 1_000,
      };

      const swap = commitSwapTransition({
        paths,
        state: initial,
        fromSlot: "blue",
        toSlot: "green",
        reason: "Deploy v2",
        log,
        now: 2_000,
      });
      assert.equal(swap.state.activeSlot, "green");
      assert.equal(swap.state.generation, 2);
      assert.equal(swap.pendingSwap.toSlot, "green");
      const swapNotice = readJsonIfExists<SwapSuccessNotice>(paths.swapSuccessNoticePath);
      assert.equal(swapNotice?.slot, "green");

      const boot = commitHealthyBoot({
        paths,
        state: swap.state,
        activeSlot: "green",
        generation: 2,
        pendingSwap: swap.pendingSwap,
        spawnedPid: 1234,
        log,
        now: 3_000,
      });
      assert.equal(boot.promoted, true);
      assert.equal(boot.state.lastKnownGoodSlot, "green");

      const bumped = commitNextGeneration(paths, boot.state, 4_000);
      assert.equal(bumped.generation, 3);

      const rolledBack = commitRollbackTransition({
        paths,
        state: bumped,
        pendingSwap: { fromSlot: "blue", toSlot: "green", reason: "Deploy v3", generation: 3 },
        exitedSlot: "green",
        exitedGeneration: 3,
        exitDesc: "exit code 1",
        captureCrashLog: (header) => writeFileSync(paths.lastCrashLogPath, header, "utf8"),
        log,
        now: 5_000,
      });
      assert.equal(rolledBack.activeSlot, "blue");
      assert.equal(rolledBack.generation, 4);
      assert.equal(existsSync(paths.swapSuccessNoticePath), false);
      const rollbackNotice = readJsonIfExists<RollbackNotice>(paths.rollbackNoticePath);
      assert.equal(rollbackNotice?.failedSlot, "green");
      assert.equal(rollbackNotice?.restoredSlot, "blue");
      assert.ok(logs.length >= 3);
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

describe("isValidRestartFlag (#245)", () => {
  it("accepts payloads with valid targetSlot and string reason", () => {
    assert.equal(
      isValidRestartFlag({ targetSlot: "blue", reason: "Deploy", requestedAt: 123 }),
      true,
    );
    assert.equal(isValidRestartFlag({ targetSlot: "green", reason: "" }), true);
  });

  it("rejects non-objects, invalid targetSlot, and non-string reason", () => {
    const invalid: unknown[] = [
      undefined,
      null,
      "green",
      42,
      [],
      {},
      { targetSlot: "purple", reason: "bad slot" },
      { targetSlot: "green" },
      { targetSlot: "green", reason: 123 },
      { targetSlot: "blue", reason: null },
    ];
    for (const candidate of invalid) {
      assert.equal(isValidRestartFlag(candidate), false);
    }
  });
});
