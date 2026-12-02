import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { getWatchdogPaths, type DeployState } from "../src/state.ts";
import { projectWatchdogSnapshot } from "../src/watchdog-status.ts";

describe("watchdog snapshot projection (#177)", () => {
  it("projects the existing payload shape and copies mutable state", () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-wd-status-"));
    const paths = getWatchdogPaths(runtimeDir);
    mkdirSync(paths.blueDir, { recursive: true });
    const state: DeployState = {
      activeSlot: "blue",
      lastKnownGoodSlot: "blue",
      generation: 4,
      updatedAt: 100,
    };
    const pendingSwap = {
      fromSlot: "blue" as const,
      toSlot: "green" as const,
      reason: "test",
      generation: 5,
    };
    const heartbeat = {
      pid: 7,
      slot: "blue" as const,
      generation: 4,
      ts: 900,
      status: "ready" as const,
    };
    const recentLogs = ["started"];
    try {
      const snapshot = projectWatchdogSnapshot({
        state,
        pid: 7,
        healthy: true,
        startedAt: 500,
        consecutiveCrashes: 2,
        heartbeat,
        pendingSwap,
        paths,
        lastCrashLog: "last crash",
        recentLogs,
        now: 1_000,
      });
      assert.deepEqual(snapshot, {
        deployState: state,
        process: { pid: 7, healthy: true, startedAt: 500, uptimeMs: 500, consecutiveCrashes: 2 },
        heartbeat: { ...heartbeat, ageMs: 100 },
        pendingSwap,
        slots: {
          blue: { exists: true, path: paths.blueDir },
          green: { exists: false, path: paths.greenDir },
        },
        lastCrashLog: "last crash",
        recentLogs: ["started"],
        serverTime: 1_000,
      });
      snapshot.deployState.generation = 99;
      snapshot.pendingSwap!.generation = 99;
      snapshot.recentLogs.push("later");
      assert.equal(state.generation, 4);
      assert.equal(pendingSwap.generation, 5);
      assert.deepEqual(recentLogs, ["started"]);
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("keeps absent heartbeat and stopped-process uptime semantics", () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-wd-status-"));
    const paths = getWatchdogPaths(runtimeDir);
    try {
      const snapshot = projectWatchdogSnapshot({
        state: { activeSlot: "green", lastKnownGoodSlot: "green", generation: 1, updatedAt: 0 },
        pid: null,
        healthy: false,
        startedAt: null,
        consecutiveCrashes: 0,
        heartbeat: undefined,
        pendingSwap: null,
        paths,
        lastCrashLog: null,
        recentLogs: [],
        now: 123,
      });
      assert.equal(snapshot.heartbeat, null);
      assert.deepEqual(snapshot.process, {
        pid: null,
        healthy: false,
        startedAt: null,
        uptimeMs: 0,
        consecutiveCrashes: 0,
      });
      assert.equal(snapshot.pendingSwap, null);
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
