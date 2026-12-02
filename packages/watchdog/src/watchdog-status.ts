import { existsSync } from "node:fs";
import type { DeployState, HeartbeatPayload, SlotName, WatchdogPaths } from "./state.ts";

export interface WatchdogSnapshot {
  deployState: DeployState;
  process: {
    pid: number | null;
    healthy: boolean;
    startedAt: number | null;
    uptimeMs: number;
    consecutiveCrashes: number;
  };
  heartbeat: (HeartbeatPayload & { ageMs: number }) | null;
  pendingSwap: { fromSlot: SlotName; toSlot: SlotName; reason: string; generation: number } | null;
  slots: {
    blue: { exists: boolean; path: string };
    green: { exists: boolean; path: string };
  };
  lastCrashLog: string | null;
  recentLogs: string[];
  serverTime: number;
}

export function projectWatchdogSnapshot(input: {
  state: DeployState;
  pid: number | null;
  healthy: boolean;
  startedAt: number | null;
  consecutiveCrashes: number;
  heartbeat: HeartbeatPayload | undefined;
  pendingSwap: WatchdogSnapshot["pendingSwap"];
  paths: WatchdogPaths;
  lastCrashLog: string | null;
  recentLogs: readonly string[];
  now?: number;
}): WatchdogSnapshot {
  const now = input.now ?? Date.now();
  return {
    deployState: { ...input.state },
    process: {
      pid: input.pid,
      healthy: input.healthy,
      startedAt: input.startedAt,
      uptimeMs: input.startedAt !== null ? Math.max(0, now - input.startedAt) : 0,
      consecutiveCrashes: input.consecutiveCrashes,
    },
    heartbeat:
      input.heartbeat !== undefined
        ? { ...input.heartbeat, ageMs: Math.max(0, now - input.heartbeat.ts) }
        : null,
    pendingSwap: input.pendingSwap !== null ? { ...input.pendingSwap } : null,
    slots: {
      blue: { exists: existsSync(input.paths.blueDir), path: input.paths.blueDir },
      green: { exists: existsSync(input.paths.greenDir), path: input.paths.greenDir },
    },
    lastCrashLog: input.lastCrashLog,
    recentLogs: [...input.recentLogs],
    serverTime: now,
  };
}
