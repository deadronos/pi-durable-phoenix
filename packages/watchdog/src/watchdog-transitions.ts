import { appendWatchdogAudit } from "./audit-backups.ts";
import {
  type DeployState,
  oppositeSlot,
  removeFileIfExists,
  type RollbackNotice,
  type SlotName,
  type SwapSuccessNotice,
  type WatchdogPaths,
  writeJsonAtomic,
} from "./state.ts";

export interface PendingSwap {
  fromSlot: SlotName;
  toSlot: SlotName;
  reason: string;
  generation: number;
}

export type ManualAction =
  | { kind: "swap"; targetSlot: SlotName; reason: string }
  | { kind: "restart" }
  | { kind: "rollback"; reason: string };

export function resolveRollbackTarget(state: DeployState, currentSlot: SlotName): SlotName {
  return state.lastKnownGoodSlot !== currentSlot
    ? state.lastKnownGoodSlot
    : oppositeSlot(currentSlot);
}

export function computeRestartBackoffMs(
  consecutiveCrashes: number,
  initialBackoffMs: number,
  maxBackoffMs: number,
): number {
  return Math.min(maxBackoffMs, initialBackoffMs * 2 ** Math.max(0, consecutiveCrashes - 1));
}

export function commitNextGeneration(
  paths: WatchdogPaths,
  state: DeployState,
  now = Date.now(),
): DeployState {
  const nextState: DeployState = {
    ...state,
    generation: state.generation + 1,
    updatedAt: now,
  };
  writeJsonAtomic(paths.deployStatePath, nextState);
  return nextState;
}

export function commitSwapTransition(input: {
  paths: WatchdogPaths;
  state: DeployState;
  fromSlot: SlotName;
  toSlot: SlotName;
  reason: string;
  log: (message: string) => void;
  now?: number;
}): { state: DeployState; pendingSwap: PendingSwap } {
  const now = input.now ?? Date.now();
  const nextGeneration = input.state.generation + 1;
  const pendingSwap: PendingSwap = {
    fromSlot: input.fromSlot,
    toSlot: input.toSlot,
    reason: input.reason,
    generation: nextGeneration,
  };
  const nextState: DeployState = {
    ...input.state,
    activeSlot: input.toSlot,
    generation: nextGeneration,
    updatedAt: now,
    lastSwapReason: input.reason,
    lastSwapAt: now,
  };
  writeJsonAtomic(input.paths.deployStatePath, nextState);

  const successNotice: SwapSuccessNotice = {
    slot: input.toSlot,
    generation: nextGeneration,
    reason: input.reason,
    swappedAt: now,
  };
  writeJsonAtomic(input.paths.swapSuccessNoticePath, successNotice);

  input.log(
    `Executing atomic swap: "${input.fromSlot}" -> "${input.toSlot}" (gen ${nextGeneration}): ${input.reason}`,
  );
  appendWatchdogAudit(input.paths.dataDir, {
    timestamp: new Date(now).toISOString(),
    type: "swap",
    slot: input.toSlot,
    generation: nextGeneration,
    summary: `Swap ${input.fromSlot} -> ${input.toSlot} (gen ${nextGeneration}): ${input.reason}`,
    details: { fromSlot: input.fromSlot, toSlot: input.toSlot, reason: input.reason },
  });

  return { state: nextState, pendingSwap };
}

export function commitHealthyBoot(input: {
  paths: WatchdogPaths;
  state: DeployState;
  activeSlot: SlotName;
  generation: number;
  pendingSwap: PendingSwap | undefined;
  spawnedPid: number;
  log: (message: string) => void;
  now?: number;
}): { state: DeployState; promoted: boolean } {
  const now = input.now ?? Date.now();
  if (input.pendingSwap !== undefined || input.state.lastKnownGoodSlot !== input.activeSlot) {
    const nextState: DeployState = {
      ...input.state,
      lastKnownGoodSlot: input.activeSlot,
      updatedAt: now,
    };
    writeJsonAtomic(input.paths.deployStatePath, nextState);
    input.log(
      `Slot "${input.activeSlot}" (gen ${input.generation}) passed health check and is now lastKnownGoodSlot.`,
    );
    appendWatchdogAudit(input.paths.dataDir, {
      timestamp: new Date(now).toISOString(),
      type: "boot",
      slot: input.activeSlot,
      generation: input.generation,
      summary: `Slot "${input.activeSlot}" (gen ${input.generation}) promoted to lastKnownGoodSlot`,
    });
    return { state: nextState, promoted: true };
  }

  input.log(
    `Slot "${input.activeSlot}" (gen ${input.generation}) is healthy (pid=${input.spawnedPid}).`,
  );
  appendWatchdogAudit(input.paths.dataDir, {
    timestamp: new Date(now).toISOString(),
    type: "boot",
    slot: input.activeSlot,
    generation: input.generation,
    summary: `Slot "${input.activeSlot}" (gen ${input.generation}) booted healthy (pid=${input.spawnedPid})`,
  });
  return { state: input.state, promoted: false };
}

export function commitRollbackTransition(input: {
  paths: WatchdogPaths;
  state: DeployState;
  pendingSwap: PendingSwap | undefined;
  exitedSlot: SlotName;
  exitedGeneration: number;
  exitDesc: string;
  captureCrashLog: (header: string) => void;
  log: (message: string) => void;
  now?: number;
}): DeployState {
  const now = input.now ?? Date.now();
  const restoreSlot = input.pendingSwap?.fromSlot ?? input.state.lastKnownGoodSlot;
  const reason = `Slot "${input.exitedSlot}" failed during boot (${input.exitDesc}).`;

  input.captureCrashLog(`[WATCHDOG ROLLBACK] ${reason}`);
  removeFileIfExists(input.paths.swapSuccessNoticePath);

  const notice: RollbackNotice = {
    failedSlot: input.exitedSlot,
    restoredSlot: restoreSlot,
    failedGeneration: input.exitedGeneration,
    reason,
    crashLogPath: input.paths.lastCrashLogPath,
    rolledBackAt: now,
  };
  writeJsonAtomic(input.paths.rollbackNoticePath, notice);

  const nextState: DeployState = {
    ...input.state,
    activeSlot: restoreSlot,
    generation: input.state.generation + 1,
    updatedAt: now,
  };
  writeJsonAtomic(input.paths.deployStatePath, nextState);

  input.log(`ROLLBACK: switching symlink back to "${restoreSlot}" (gen ${nextState.generation}).`);
  appendWatchdogAudit(input.paths.dataDir, {
    timestamp: new Date(now).toISOString(),
    type: "rollback",
    slot: restoreSlot,
    generation: nextState.generation,
    summary: `Rollback ${input.exitedSlot} -> ${restoreSlot}: ${reason}`,
    details: { failedSlot: input.exitedSlot, restoredSlot: restoreSlot, reason },
  });

  return nextState;
}
