import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export type SlotName = "blue" | "green";

export const SWAP_EXIT_CODE = 42;

export interface HeartbeatPayload {
  pid: number;
  slot: SlotName;
  generation: number;
  ts: number;
  status: "ready";
}

export interface RestartFlagPayload {
  targetSlot: SlotName;
  reason: string;
  requestedAt: number;
}

export interface DeployState {
  activeSlot: SlotName;
  lastKnownGoodSlot: SlotName;
  generation: number;
  updatedAt: number;
  lastSwapReason?: string;
  lastSwapAt?: number;
}

export interface RollbackNotice {
  failedSlot: SlotName;
  restoredSlot: SlotName;
  failedGeneration: number;
  reason: string;
  crashLogPath: string;
  rolledBackAt: number;
}

export interface SwapSuccessNotice {
  slot: SlotName;
  generation: number;
  reason: string;
  swappedAt: number;
}

export interface IpcPaths {
  dataDir: string;
  sqlitePath: string;
  heartbeatPath: string;
  restartFlagPath: string;
  deployStatePath: string;
  lastCrashLogPath: string;
  rollbackNoticePath: string;
  swapSuccessNoticePath: string;
}

export function getIpcPaths(dataDir: string): IpcPaths {
  return {
    dataDir,
    sqlitePath: join(dataDir, "agent.sqlite"),
    heartbeatPath: join(dataDir, "heartbeat.json"),
    restartFlagPath: join(dataDir, "restart.flag"),
    deployStatePath: join(dataDir, "deploy-state.json"),
    lastCrashLogPath: join(dataDir, "last-crash.log"),
    rollbackNoticePath: join(dataDir, "rollback-notice.json"),
    swapSuccessNoticePath: join(dataDir, "swap-success.json"),
  };
}

export function oppositeSlot(slot: SlotName): SlotName {
  return slot === "blue" ? "green" : "blue";
}

export function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

export function readJsonIfExists<T>(filePath: string): T | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function removeFileIfExists(filePath: string): void {
  if (existsSync(filePath)) {
    try {
      unlinkSync(filePath);
    } catch {
      // Ignore races if file was already removed.
    }
  }
}
