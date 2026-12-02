import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";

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

/**
 * Duplicated from `@pi-phoenix/core` on purpose: the watchdog may import node builtins only
 * (`builtin-imports.test.ts`), because it has to boot when the workspace packages are broken.
 *
 * The temp name carries a `randomUUID()` and the file is opened with `{ flag: "wx" }` so two
 * writes in the same millisecond cannot share a temp path or truncate each other (#123).
 */
export function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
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

function isSlotName(value: unknown): value is SlotName {
  return value === "blue" || value === "green";
}

/**
 * Read `deploy-state.json`, refusing to trust its shape.
 *
 * A truncated or hand-edited file used to be accepted verbatim: the supervisor would then believe
 * "blue is active, generation 1", while the `current` symlink still pointed at the real slot — state
 * and reality disagreeing in the one file that decides which code boots. A malformed file is now
 * reported loudly and reconstructed from the symlink, which is the only other source of truth (#92).
 */
export function loadOrInitDeployState(paths: WatchdogPaths): DeployState {
  const existing = readJsonIfExists<Partial<DeployState>>(paths.deployStatePath);
  if (existing !== undefined) {
    const valid =
      isSlotName(existing.activeSlot) &&
      isSlotName(existing.lastKnownGoodSlot) &&
      typeof existing.generation === "number" &&
      Number.isSafeInteger(existing.generation) &&
      existing.generation >= 1;
    if (valid) {
      return existing as DeployState;
    }
    console.error(
      `[watchdog] deploy-state.json is malformed (activeSlot=${String(existing.activeSlot)}, lastKnownGoodSlot=${String(existing.lastKnownGoodSlot)}, generation=${String(existing.generation)}); rebuilding it from the current symlink.`,
    );
  }

  // The symlink is what the container actually boots, so prefer it over a hardcoded "blue".
  const fromLink = readSlotFromCurrentLink(paths);
  const initial: DeployState = {
    activeSlot: fromLink ?? "blue",
    lastKnownGoodSlot: fromLink ?? "blue",
    generation: 1,
    updatedAt: Date.now(),
  };
  writeJsonAtomic(paths.deployStatePath, initial);
  return initial;
}

/** Slot the `current` symlink points at, or undefined when it is missing/unreadable. */
function readSlotFromCurrentLink(paths: WatchdogPaths): SlotName | undefined {
  try {
    const target = realpathSync(paths.currentLink);
    const base = basename(target);
    return isSlotName(base) ? base : undefined;
  } catch {
    return undefined;
  }
}
