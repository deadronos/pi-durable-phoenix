import type { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapSlots, isSlotSeeded } from "./bootstrap.ts";
import { createDashboardServer, type DashboardServer } from "./dashboard.ts";
import {
  type DeployState,
  getWatchdogPaths,
  type HeartbeatPayload,
  isValidRestartFlag,
  loadOrInitDeployState,
  oppositeSlot,
  readJsonIfExists,
  removeFileIfExists,
  type SlotName,
  slotDirFor,
  SWAP_EXIT_CODE,
  switchCurrentSymlink,
  type WatchdogPaths,
} from "./state.ts";
import { WatchdogLogStore } from "./watchdog-logs.ts";
import {
  isHeartbeatFresh,
  resolveSlotEntrypoint,
  spawnSlotChild,
  stopChildGracefully,
  terminateChildWithEscalation,
  wireChildOutput,
} from "./watchdog-process.ts";
import { projectWatchdogSnapshot, type WatchdogSnapshot } from "./watchdog-status.ts";
import {
  commitHealthyBoot,
  commitNextGeneration,
  commitRollbackTransition,
  commitSwapTransition,
  computeRestartBackoffMs,
  type ManualAction,
  type PendingSwap,
  resolveRollbackTarget,
} from "./watchdog-transitions.ts";

export interface WatchdogConfig {
  runtimeDir: string;
  repoRoot?: string;
  entrypoint?: string;
  bootGraceMs?: number;
  heartbeatPollMs?: number;
  heartbeatStaleMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  extraEnv?: NodeJS.ProcessEnv;
  silent?: boolean;
}

export type { WatchdogSnapshot } from "./watchdog-status.ts";

export type WatchdogEvent =
  | { type: "status"; snapshot: WatchdogSnapshot }
  | { type: "log"; line: string; ts: number };

export class WatchdogSupervisor {
  readonly paths: WatchdogPaths;
  private readonly config: Required<
    Pick<
      WatchdogConfig,
      | "entrypoint"
      | "bootGraceMs"
      | "heartbeatPollMs"
      | "heartbeatStaleMs"
      | "initialBackoffMs"
      | "maxBackoffMs"
      | "silent"
    >
  > & { extraEnv?: NodeJS.ProcessEnv };

  private state: DeployState;
  private child: ChildProcess | undefined;
  private childHealthy = false;
  private childStartedAt: number | null = null;
  private pendingSwap: PendingSwap | undefined;
  private manualAction: ManualAction | undefined;
  private readonly logStore: WatchdogLogStore;
  private listeners = new Set<(event: WatchdogEvent) => void>();
  private pollTimer: NodeJS.Timeout | undefined;
  private bootTimer: NodeJS.Timeout | undefined;
  private restartTimer: NodeJS.Timeout | undefined;
  private consecutiveCrashes = 0;
  private stopping = false;

  constructor(options: WatchdogConfig) {
    this.paths = getWatchdogPaths(resolve(options.runtimeDir));
    this.config = {
      entrypoint: options.entrypoint ?? "src/index.ts",
      bootGraceMs: options.bootGraceMs ?? 15_000,
      heartbeatPollMs: options.heartbeatPollMs ?? 1_000,
      heartbeatStaleMs: options.heartbeatStaleMs ?? 15_000,
      initialBackoffMs: options.initialBackoffMs ?? 1_000,
      maxBackoffMs: options.maxBackoffMs ?? 30_000,
      extraEnv: options.extraEnv,
      silent: options.silent ?? false,
    };

    if (
      options.repoRoot !== undefined &&
      (!isSlotSeeded(this.paths.blueDir) || !isSlotSeeded(this.paths.greenDir))
    ) {
      bootstrapSlots({
        runtimeDir: this.paths.runtimeDir,
        repoRoot: options.repoRoot,
      });
    }

    mkdirSync(this.paths.dataDir, { recursive: true });
    this.state = loadOrInitDeployState(this.paths);
    switchCurrentSymlink(this.paths, this.state.activeSlot);
    this.logStore = new WatchdogLogStore({
      lastCrashLogPath: this.paths.lastCrashLogPath,
      onLog: (line, ts) => this.emit({ type: "log", line, ts }),
    });
  }

  getDeployState(): DeployState {
    return { ...this.state };
  }

  getReadiness(): { ok: boolean; slot: SlotName; generation: number } {
    const { activeSlot: slot, generation } = this.state;
    const hb = readJsonIfExists<HeartbeatPayload>(this.paths.heartbeatPath);
    return {
      ok: !this.stopping && this.childHealthy && this.hasFreshHeartbeat(hb),
      slot,
      generation,
    };
  }

  private hasFreshHeartbeat(
    hb: HeartbeatPayload | undefined,
    now = Date.now(),
  ): hb is HeartbeatPayload {
    return isHeartbeatFresh({
      child: this.child,
      childStartedAt: this.childStartedAt,
      activeSlot: this.state.activeSlot,
      generation: this.state.generation,
      heartbeat: hb,
      heartbeatStaleMs: this.config.heartbeatStaleMs,
      now,
    });
  }

  /**
   * The active slot and generation, cheaply — `/api/actions/*` and the auth endpoints stamp them on
   * the events they record, which `getSnapshot()` would answer by reading the heartbeat and crash log
   * (#140 P2-4).
   */
  deployState(): { slot: SlotName; generation: number } {
    return { slot: this.state.activeSlot, generation: this.state.generation };
  }

  getSnapshot(): WatchdogSnapshot {
    const hb = readJsonIfExists<HeartbeatPayload>(this.paths.heartbeatPath);
    const now = Date.now();
    return projectWatchdogSnapshot({
      state: this.state,
      pid: this.child?.pid ?? null,
      healthy: !this.stopping && this.childHealthy && this.hasFreshHeartbeat(hb, now),
      startedAt: this.childStartedAt,
      consecutiveCrashes: this.consecutiveCrashes,
      heartbeat: hb,
      pendingSwap: this.pendingSwap ?? null,
      paths: this.paths,
      lastCrashLog: this.logStore.readLastCrashLog(),
      now,
      recentLogs: this.logStore.getRecentLogs(),
    });
  }

  subscribe(listener: (event: WatchdogEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  appendExternalLog(line: string): void {
    this.logStore.pushLines(line);
  }

  private terminateActiveChild(child: ChildProcess): void {
    terminateChildWithEscalation(child, {
      isActive: () => this.child === child,
      onEscalate: (timeoutMs) =>
        this.log(
          `Child pid=${String(child.pid)} did not exit within ${timeoutMs}ms of SIGTERM; sending SIGKILL.`,
        ),
    });
  }

  private runOrDeferManualAction(action: ManualAction, immediate: () => void): void {
    this.manualAction = action;
    if (this.child !== undefined && this.child.exitCode === null) {
      this.terminateActiveChild(this.child);
    } else {
      this.manualAction = undefined;
      immediate();
    }
  }

  triggerManualSwap(reason = "Manual swap from dashboard"): { targetSlot: SlotName } {
    const targetSlot = oppositeSlot(this.state.activeSlot);
    this.log(`Manual swap requested -> "${targetSlot}" (${reason}).`);
    this.runOrDeferManualAction({ kind: "swap", targetSlot, reason }, () => {
      this.executeSwap(this.state.activeSlot, targetSlot, reason);
    });
    return { targetSlot };
  }

  triggerManualRestart(): void {
    this.log(`Manual restart requested for slot "${this.state.activeSlot}".`);
    this.runOrDeferManualAction({ kind: "restart" }, () => {
      this.state = commitNextGeneration(this.paths, this.state);
      this.spawnActiveSlot();
    });
  }

  triggerManualRollback(reason = "Manual rollback from dashboard"): { targetSlot: SlotName } {
    const targetSlot = resolveRollbackTarget(this.state, this.state.activeSlot);
    this.log(`Manual rollback requested -> "${targetSlot}" (${reason}).`);
    this.runOrDeferManualAction({ kind: "rollback", reason }, () => {
      this.executeSwap(this.state.activeSlot, targetSlot, reason);
    });
    return { targetSlot };
  }

  start(): void {
    this.stopping = false;
    this.spawnActiveSlot();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.clearTimers();
    await stopChildGracefully(this.child);
  }

  private emit(event: WatchdogEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never allow a dashboard subscriber error to crash the supervisor.
      }
    }
  }

  private emitStatus(): void {
    this.emit({ type: "status", snapshot: this.getSnapshot() });
  }

  private log(message: string): void {
    const formatted = `[watchdog] ${message}`;
    this.logStore.pushLines(formatted);
    if (!this.config.silent) {
      console.log(formatted);
    }
  }

  private clearTimers(): void {
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.bootTimer !== undefined) {
      clearTimeout(this.bootTimer);
      this.bootTimer = undefined;
    }
    if (this.restartTimer !== undefined) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
  }

  private executeSwap(fromSlot: SlotName, toSlot: SlotName, reason: string): void {
    const committed = commitSwapTransition({
      paths: this.paths,
      state: this.state,
      fromSlot,
      toSlot,
      reason,
      log: (msg) => this.log(msg),
    });
    this.pendingSwap = committed.pendingSwap;
    this.state = committed.state;
    this.spawnActiveSlot();
  }

  private spawnActiveSlot(): void {
    if (this.stopping) return;
    this.clearTimers();

    const activeSlot = this.state.activeSlot;
    const stagingSlot = oppositeSlot(activeSlot);
    const liveDir = slotDirFor(this.paths, activeSlot);
    const stagingDir = slotDirFor(this.paths, stagingSlot);
    const generation = this.state.generation;

    switchCurrentSymlink(this.paths, activeSlot);
    this.childHealthy = false;
    this.childStartedAt = Date.now();
    this.logStore.resetBuffer();

    const resolvedEntry = resolveSlotEntrypoint(liveDir, this.config.entrypoint);
    this.log(
      `Spawning slot="${activeSlot}" (gen ${generation}) cwd=${this.paths.currentLink} entry=${resolvedEntry}`,
    );

    const child = spawnSlotChild({
      liveDir,
      stagingDir,
      activeSlot,
      generation,
      entrypoint: resolvedEntry,
      currentLink: this.paths.currentLink,
      dataDir: this.paths.dataDir,
      extraEnv: this.config.extraEnv,
    });
    this.child = child;
    this.emitStatus();
    wireChildOutput(child, (text) => this.logStore.appendOutput(text), this.config.silent);

    const spawnedPid = child.pid;
    let lastFreshHeartbeatAt = Date.now();

    this.bootTimer = setTimeout(() => {
      if (this.stopping || this.child !== child || this.childHealthy) return;
      this.log(
        `Boot grace window (${this.config.bootGraceMs}ms) expired without heartbeat from pid=${String(spawnedPid)}. Killing child.`,
      );
      this.logStore.appendOutput(
        `\n[watchdog] Boot grace timeout after ${this.config.bootGraceMs}ms with no healthy heartbeat.\n`,
      );
      child.kill("SIGKILL");
    }, this.config.bootGraceMs);
    this.bootTimer.unref();

    this.pollTimer = setInterval(() => {
      if (this.stopping || this.child !== child || spawnedPid === undefined) return;
      const hb = readJsonIfExists<HeartbeatPayload>(this.paths.heartbeatPath);
      if (this.hasFreshHeartbeat(hb)) {
        lastFreshHeartbeatAt = hb.ts;
        if (!this.childHealthy) {
          this.childHealthy = true;
          this.consecutiveCrashes = 0;
          if (this.bootTimer !== undefined) {
            clearTimeout(this.bootTimer);
            this.bootTimer = undefined;
          }
          const bootResult = commitHealthyBoot({
            paths: this.paths,
            state: this.state,
            activeSlot,
            generation,
            pendingSwap: this.pendingSwap,
            spawnedPid,
            log: (msg) => this.log(msg),
          });
          this.state = bootResult.state;
          if (bootResult.promoted) {
            this.pendingSwap = undefined;
          }
          this.emitStatus();
          return;
        }
      } else if (
        this.childHealthy &&
        Date.now() - lastFreshHeartbeatAt > this.config.heartbeatStaleMs
      ) {
        this.log("Heartbeat missing, invalid, or stale. Restarting.");
        this.logStore.appendOutput("\n[watchdog] Heartbeat missing, invalid, or stale.\n");
        child.kill("SIGKILL");
      }
    }, this.config.heartbeatPollMs);
    this.pollTimer.unref();

    let settled = false;
    const finishChild = (
      code: number | null,
      signal: NodeJS.Signals | null,
      spawnError?: Error,
    ): void => {
      if (settled) return;
      settled = true;
      if (this.child === child) {
        this.child = undefined;
        this.childStartedAt = null;
      }
      this.clearTimers();
      if (this.stopping) return;

      if (spawnError !== undefined) {
        this.log(`Failed to spawn slot "${activeSlot}" (gen ${generation}): ${spawnError.message}`);
        this.logStore.appendOutput(`\n[watchdog] Spawn error: ${spawnError.message}\n`);
      }

      this.handleChildExit(code, signal, activeSlot, generation, spawnError);
    };

    child.once("error", (err) => {
      finishChild(null, null, err);
    });

    child.once("exit", (code, signal) => {
      finishChild(code, signal);
    });
  }

  private handleChildExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    exitedSlot: SlotName,
    exitedGeneration: number,
    spawnError?: Error,
  ): void {
    const exitDesc =
      spawnError !== undefined
        ? `spawn error: ${spawnError.message}`
        : signal !== null
          ? `signal ${signal}`
          : `exit code ${String(code)}`;
    this.log(`Slot "${exitedSlot}" (gen ${exitedGeneration}) exited with ${exitDesc}.`);

    // 0. Operator-initiated dashboard action
    if (this.manualAction !== undefined) {
      const action = this.manualAction;
      this.manualAction = undefined;
      if (action.kind === "swap") {
        this.executeSwap(exitedSlot, action.targetSlot, action.reason);
        return;
      }
      if (action.kind === "rollback") {
        const target = resolveRollbackTarget(this.state, exitedSlot);
        this.executeSwap(exitedSlot, target, action.reason);
        return;
      }
      this.state = commitNextGeneration(this.paths, this.state);
      this.spawnActiveSlot();
      return;
    }

    // 1. Intentional blue/green swap request from agent tool
    if (code === SWAP_EXIT_CODE) {
      const flag = readJsonIfExists<unknown>(this.paths.restartFlagPath);
      removeFileIfExists(this.paths.restartFlagPath);
      if (isValidRestartFlag(flag)) {
        this.executeSwap(exitedSlot, flag.targetSlot, flag.reason);
        return;
      }
      if (flag !== undefined) {
        this.log(
          "Ignoring malformed restart.flag payload on swap exit; falling back to crash recovery.",
        );
      }
    }

    // 2. Failed boot during swap -> instant atomic rollback!
    const failedDuringBoot = !this.childHealthy;
    const canRollback =
      this.pendingSwap !== undefined || this.state.lastKnownGoodSlot !== exitedSlot;

    if (failedDuringBoot && canRollback) {
      this.state = commitRollbackTransition({
        paths: this.paths,
        state: this.state,
        pendingSwap: this.pendingSwap,
        exitedSlot,
        exitedGeneration,
        exitDesc,
        captureCrashLog: (header) => this.logStore.captureCrashLog(header),
        log: (msg) => this.log(msg),
      });
      this.pendingSwap = undefined;
      this.spawnActiveSlot();
      return;
    }

    // 3. Ordinary crash of lastKnownGoodSlot -> restart with capped exponential backoff
    this.consecutiveCrashes += 1;
    this.logStore.captureCrashLog(`[WATCHDOG CRASH] Slot "${exitedSlot}" exited (${exitDesc}).`);
    this.emitStatus();

    const backoffMs = computeRestartBackoffMs(
      this.consecutiveCrashes,
      this.config.initialBackoffMs,
      this.config.maxBackoffMs,
    );
    this.log(`Restarting "${exitedSlot}" in ${backoffMs}ms (crash #${this.consecutiveCrashes})...`);

    this.restartTimer = setTimeout(() => {
      this.state = commitNextGeneration(this.paths, this.state);
      this.spawnActiveSlot();
    }, backoffMs);
    this.restartTimer.unref();
  }
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(thisDir, "../../..");
  const runtimeDir = resolve(process.env.PHOENIX_RUNTIME_DIR ?? join(repoRoot, "runtime"));
  const supervisor = new WatchdogSupervisor({
    runtimeDir,
    repoRoot,
    entrypoint: "packages/agent/src/index.ts",
    bootGraceMs: parseNonNegativeInt(process.env.PHOENIX_BOOT_GRACE_MS, 15_000) || 15_000,
    heartbeatStaleMs: parseNonNegativeInt(process.env.PHOENIX_HEARTBEAT_STALE_MS, 15_000) || 15_000,
  });

  const dashboardPort = parseNonNegativeInt(process.env.PHOENIX_DASHBOARD_PORT, 3030);
  const dashboardHost = process.env.PHOENIX_DASHBOARD_HOST?.trim() || "127.0.0.1";
  let dashboard: DashboardServer | undefined;

  let shuttingDown = false;
  const shutdown = (exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void Promise.allSettled([supervisor.stop(), dashboard?.stop()]).then(() =>
      process.exit(exitCode),
    );
  };

  if (dashboardPort > 0) {
    dashboard = createDashboardServer(supervisor, { host: dashboardHost, port: dashboardPort });
    void dashboard
      .start()
      .then((addr) => {
        console.log(`[watchdog] Dashboard listening at http://${addr.host}:${addr.port}`);
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[watchdog] Dashboard failed to start: ${message}`);
        shutdown(1);
      });
  }

  const handleSignal = (sig: NodeJS.Signals) => {
    console.log(`[watchdog] Received ${sig}, shutting down...`);
    shutdown(0);
  };

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));

  supervisor.start();
}
