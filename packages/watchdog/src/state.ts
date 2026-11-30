import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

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

export interface WatchdogPaths {
  runtimeDir: string;
  dataDir: string;
  slotsDir: string;
  blueDir: string;
  greenDir: string;
  currentLink: string;
  deployStatePath: string;
  heartbeatPath: string;
  restartFlagPath: string;
  lastCrashLogPath: string;
  rollbackNoticePath: string;
  swapSuccessNoticePath: string;
}

export function getWatchdogPaths(runtimeDir: string): WatchdogPaths {
  const dataDir = join(runtimeDir, "data");
  const slotsDir = join(runtimeDir, "slots");
  return {
    runtimeDir,
    dataDir,
    slotsDir,
    blueDir: join(slotsDir, "blue"),
    greenDir: join(slotsDir, "green"),
    currentLink: join(runtimeDir, "current"),
    deployStatePath: join(dataDir, "deploy-state.json"),
    heartbeatPath: join(dataDir, "heartbeat.json"),
    restartFlagPath: join(dataDir, "restart.flag"),
    lastCrashLogPath: join(dataDir, "last-crash.log"),
    rollbackNoticePath: join(dataDir, "rollback-notice.json"),
    swapSuccessNoticePath: join(dataDir, "swap-success.json"),
  };
}

export function slotDirFor(paths: WatchdogPaths, slot: SlotName): string {
  return slot === "blue" ? paths.blueDir : paths.greenDir;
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
      // Ignore if already removed.
    }
  }
}

/**
 * Atomically point `runtime/current` to `slots/<slot>` using a temporary symlink + rename.
 */
export function switchCurrentSymlink(paths: WatchdogPaths, slot: SlotName): void {
  mkdirSync(paths.runtimeDir, { recursive: true });
  const targetDir = slotDirFor(paths, slot);
  const relTarget = relative(paths.runtimeDir, targetDir);
  const tmpLink = join(paths.runtimeDir, `.current.${process.pid}.${Date.now()}.tmp`);

  if (existsSync(tmpLink)) {
    unlinkSync(tmpLink);
  }
  symlinkSync(relTarget, tmpLink, "dir");

  // If an old non-symlink file somehow exists, clear it first; renameSync replaces symlinks atomically.
  try {
    const stat = lstatSync(paths.currentLink);
    if (!stat.isSymbolicLink()) {
      unlinkSync(paths.currentLink);
    }
  } catch {
    // currentLink does not exist yet.
  }

  renameSync(tmpLink, paths.currentLink);
}

export function loadOrInitDeployState(paths: WatchdogPaths): DeployState {
  const existing = readJsonIfExists<DeployState>(paths.deployStatePath);
  if (existing !== undefined) {
    return existing;
  }
  const initial: DeployState = {
    activeSlot: "blue",
    lastKnownGoodSlot: "blue",
    generation: 1,
    updatedAt: Date.now(),
  };
  writeJsonAtomic(paths.deployStatePath, initial);
  return initial;
}
