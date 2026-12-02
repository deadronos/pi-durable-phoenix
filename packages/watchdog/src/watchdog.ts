import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendWatchdogAudit } from "./audit-backups.ts";
import { bootstrapSlots, isSlotSeeded } from "./bootstrap.ts";
import { createDashboardServer, type DashboardServer } from "./dashboard.ts";
import {
  type DeployState,
  getWatchdogPaths,
  type HeartbeatPayload,
  loadOrInitDeployState,
  oppositeSlot,
  readJsonIfExists,
  removeFileIfExists,
  type RestartFlagPayload,
  type RollbackNotice,
  type SlotName,
  slotDirFor,
  SWAP_EXIT_CODE,
  type SwapSuccessNotice,
  switchCurrentSymlink,
  type WatchdogPaths,
  writeJsonAtomic,
} from "./state.ts";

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

export type WatchdogEvent =
  | { type: "status"; snapshot: WatchdogSnapshot }
  | { type: "log"; line: string; ts: number };

interface PendingSwap {
  fromSlot: SlotName;
  toSlot: SlotName;
  reason: string;
  generation: number;
}

const MAX_LOG_CHARS = 24_000;
const MAX_RECENT_LOG_LINES = 200;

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
  private manualAction:
    | { kind: "swap"; targetSlot: SlotName; reason: string }
    | { kind: "restart" }
    | { kind: "rollback"; reason: string }
    | undefined;
  private logBuffer = "";
  private recentLogs: string[] = [];
  /**
   * `getSnapshot()` runs on every `/api/status` **and** on every SSE status broadcast (every few
   * seconds), so reading `last-crash.log` there meant a synchronous disk read per subscriber per tick
   * (#118). The file only changes when a crash is captured or an operator replaces it, which the
   * mtime/size pair detects.
   */
  private crashLogCache: { text: string | null; mtimeMs: number; size: number } | undefined;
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

  private hasFreshHeartbeat(hb: HeartbeatPayload | undefined): hb is HeartbeatPayload {
    const child = this.child;
    return (
      child?.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null &&
      this.childStartedAt !== null &&
      hb?.status === "ready" &&
      hb.pid === child.pid &&
      hb.slot === this.state.activeSlot &&
      hb.generation === this.state.generation &&
      hb.ts >= this.childStartedAt &&
      hb.ts <= Date.now() &&
      Date.now() - hb.ts <= this.config.heartbeatStaleMs
    );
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
    const lastCrashLog = this.readLastCrashLog();

    return {
      deployState: { ...this.state },
      process: {
        pid: this.child?.pid ?? null,
        healthy: !this.stopping && this.childHealthy && this.hasFreshHeartbeat(hb),
        startedAt: this.childStartedAt,
        uptimeMs: this.childStartedAt !== null ? Math.max(0, now - this.childStartedAt) : 0,
        consecutiveCrashes: this.consecutiveCrashes,
      },
      heartbeat: hb !== undefined ? { ...hb, ageMs: Math.max(0, now - hb.ts) } : null,
      pendingSwap: this.pendingSwap !== undefined ? { ...this.pendingSwap } : null,
      slots: {
        blue: { exists: existsSync(this.paths.blueDir), path: this.paths.blueDir },
        green: { exists: existsSync(this.paths.greenDir), path: this.paths.greenDir },
      },
      lastCrashLog,
      recentLogs: [...this.recentLogs],
      serverTime: now,
    };
  }

  subscribe(listener: (event: WatchdogEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  appendExternalLog(line: string): void {
    this.pushLogLines(line);
  }

  private terminateChildWithEscalation(child: ChildProcess, timeoutMs = 5_000): void {
    child.kill("SIGTERM");
    const killTimer = setTimeout(() => {
      if (this.child === child && child.exitCode === null) {
        this.log(
          `Child pid=${String(child.pid)} did not exit within ${timeoutMs}ms of SIGTERM; sending SIGKILL.`,
        );
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    killTimer.unref();
    child.once("exit", () => clearTimeout(killTimer));
  }

  triggerManualSwap(reason = "Manual swap from dashboard"): { targetSlot: SlotName } {
    const targetSlot = oppositeSlot(this.state.activeSlot);
    this.log(`Manual swap requested -> "${targetSlot}" (${reason}).`);
    this.manualAction = { kind: "swap", targetSlot, reason };
    if (this.child !== undefined && this.child.exitCode === null) {
      this.terminateChildWithEscalation(this.child);
    } else {
      this.manualAction = undefined;
      this.executeSwap(this.state.activeSlot, targetSlot, reason);
    }
    return { targetSlot };
  }

  triggerManualRestart(): void {
    this.log(`Manual restart requested for slot "${this.state.activeSlot}".`);
    this.manualAction = { kind: "restart" };
    if (this.child !== undefined && this.child.exitCode === null) {
      this.terminateChildWithEscalation(this.child);
    } else {
      this.manualAction = undefined;
      this.state = {
        ...this.state,
        generation: this.state.generation + 1,
        updatedAt: Date.now(),
      };
      writeJsonAtomic(this.paths.deployStatePath, this.state);
      this.spawnActiveSlot();
    }
  }

  triggerManualRollback(reason = "Manual rollback from dashboard"): { targetSlot: SlotName } {
    const targetSlot =
      this.state.lastKnownGoodSlot !== this.state.activeSlot
        ? this.state.lastKnownGoodSlot
        : oppositeSlot(this.state.activeSlot);
    this.log(`Manual rollback requested -> "${targetSlot}" (${reason}).`);
    this.manualAction = { kind: "rollback", reason };
    if (this.child !== undefined && this.child.exitCode === null) {
      this.terminateChildWithEscalation(this.child);
    } else {
      this.manualAction = undefined;
      this.executeSwap(this.state.activeSlot, targetSlot, reason);
    }
    return { targetSlot };
  }

  start(): void {
    this.stopping = false;
    this.spawnActiveSlot();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.clearTimers();

    const active = this.child;
    if (active === undefined || active.exitCode !== null) {
      return;
    }

    await new Promise<void>((resolveStop) => {
      const killTimer = setTimeout(() => {
        active.kill("SIGKILL");
        resolveStop();
      }, 3_000);
      killTimer.unref();

      active.once("exit", () => {
        clearTimeout(killTimer);
        resolveStop();
      });
      active.kill("SIGTERM");
    });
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

  private pushLogLines(text: string): void {
    const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
    const ts = Date.now();
    for (const line of lines) {
      this.recentLogs.push(line);
      if (this.recentLogs.length > MAX_RECENT_LOG_LINES) {
        this.recentLogs.shift();
      }
      this.emit({ type: "log", line, ts });
    }
  }

  private log(message: string): void {
    const formatted = `[watchdog] ${message}`;
    this.pushLogLines(formatted);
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

  private appendLog(chunk: string): void {
    this.logBuffer += chunk;
    if (this.logBuffer.length > MAX_LOG_CHARS) {
      this.logBuffer = this.logBuffer.slice(-MAX_LOG_CHARS);
    }
    this.pushLogLines(chunk);
  }

  private captureCrashLog(header: string): void {
    const content = `${header}\nTimestamp: ${new Date().toISOString()}\n\n${this.logBuffer.trim() || "(no output captured)"}\n`;
    writeFileSync(this.paths.lastCrashLogPath, content, "utf8");
    // Cache it right here: the crash is exactly when every dashboard subscriber starts polling for
    // the log, and re-reading it on each broadcast would be the most expensive moment to do it.
    this.crashLogCache = this.describeCrashLog(content);
  }

  /** Tail of the crash log for the snapshot; `last-crash.log` can grow with a long boot trace. */
  private describeCrashLog(content: string): { text: string; mtimeMs: number; size: number } {
    try {
      const stat = statSync(this.paths.lastCrashLogPath);
      return { text: content.slice(-8_000), mtimeMs: stat.mtimeMs, size: stat.size };
    } catch {
      return { text: content.slice(-8_000), mtimeMs: 0, size: 0 };
    }
  }

  private readLastCrashLog(): string | null {
    try {
      const stat = statSync(this.paths.lastCrashLogPath);
      // A 2 ms tolerance, not an exact compare. `fs` timestamps are float milliseconds, so a value
      // that came back through a `Date` (a restore, a copy tool, a test) is truncated to whole
      // milliseconds and compares as "different" against a native `mtimeMs` that carries a fraction.
      // The cost of the tolerance is a 2 ms wider window in which a same-size rewrite is served
      // stale — no real crash log write does that, and the alternative is a disk read per snapshot.
      const cached = this.crashLogCache;
      if (
        cached !== undefined &&
        cached.size === stat.size &&
        Math.abs(cached.mtimeMs - stat.mtimeMs) <= 2
      ) {
        return cached.text;
      }
      const text = readFileSync(this.paths.lastCrashLogPath, "utf8").slice(-8_000);
      this.crashLogCache = { text, mtimeMs: stat.mtimeMs, size: stat.size };
      return text;
    } catch {
      // Missing/unreadable: there is no crash log to show, and a later file must not hit the cache.
      this.crashLogCache = undefined;
      return null;
    }
  }

  private executeSwap(fromSlot: SlotName, toSlot: SlotName, reason: string): void {
    const nextGeneration = this.state.generation + 1;
    this.pendingSwap = {
      fromSlot,
      toSlot,
      reason,
      generation: nextGeneration,
    };
    this.state = {
      ...this.state,
      activeSlot: toSlot,
      generation: nextGeneration,
      updatedAt: Date.now(),
      lastSwapReason: reason,
      lastSwapAt: Date.now(),
    };
    writeJsonAtomic(this.paths.deployStatePath, this.state);

    const successNotice: SwapSuccessNotice = {
      slot: toSlot,
      generation: nextGeneration,
      reason,
      swappedAt: Date.now(),
    };
    writeJsonAtomic(this.paths.swapSuccessNoticePath, successNotice);

    this.log(
      `Executing atomic swap: "${fromSlot}" -> "${toSlot}" (gen ${nextGeneration}): ${reason}`,
    );
    appendWatchdogAudit(this.paths.dataDir, {
      timestamp: new Date().toISOString(),
      type: "swap",
      slot: toSlot,
      generation: nextGeneration,
      summary: `Swap ${fromSlot} -> ${toSlot} (gen ${nextGeneration}): ${reason}`,
      details: { fromSlot, toSlot, reason },
    });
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
    this.logBuffer = "";

    const resolvedEntry = existsSync(join(liveDir, this.config.entrypoint))
      ? this.config.entrypoint
      : existsSync(join(liveDir, "packages/agent/src/index.ts"))
        ? "packages/agent/src/index.ts"
        : "src/index.ts";

    this.log(
      `Spawning slot="${activeSlot}" (gen ${generation}) cwd=${this.paths.currentLink} entry=${resolvedEntry}`,
    );

    const child = spawn(process.execPath, [resolvedEntry], {
      cwd: this.paths.currentLink,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...this.config.extraEnv,
        PHOENIX_SLOT: activeSlot,
        PHOENIX_GENERATION: String(generation),
        PHOENIX_LIVE_DIR: liveDir,
        PHOENIX_STAGING_DIR: stagingDir,
        PHOENIX_DATA_DIR: this.paths.dataDir,
      },
    });
    this.child = child;
    this.emitStatus();

    child.stdout?.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      this.appendLog(text);
      if (!this.config.silent) process.stdout.write(text);
    });

    child.stderr?.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      this.appendLog(text);
      if (!this.config.silent) process.stderr.write(text);
    });

    const spawnedPid = child.pid;
    let lastFreshHeartbeatAt = Date.now();

    this.bootTimer = setTimeout(() => {
      if (this.stopping || this.child !== child || this.childHealthy) return;
      this.log(
        `Boot grace window (${this.config.bootGraceMs}ms) expired without heartbeat from pid=${String(spawnedPid)}. Killing child.`,
      );
      this.appendLog(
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
          if (this.pendingSwap !== undefined || this.state.lastKnownGoodSlot !== activeSlot) {
            this.state.lastKnownGoodSlot = activeSlot;
            this.state.updatedAt = Date.now();
            writeJsonAtomic(this.paths.deployStatePath, this.state);
            this.log(
              `Slot "${activeSlot}" (gen ${generation}) passed health check and is now lastKnownGoodSlot.`,
            );
            appendWatchdogAudit(this.paths.dataDir, {
              timestamp: new Date().toISOString(),
              type: "boot",
              slot: activeSlot,
              generation,
              summary: `Slot "${activeSlot}" (gen ${generation}) promoted to lastKnownGoodSlot`,
            });
            this.pendingSwap = undefined;
          } else {
            this.log(`Slot "${activeSlot}" (gen ${generation}) is healthy (pid=${spawnedPid}).`);
            appendWatchdogAudit(this.paths.dataDir, {
              timestamp: new Date().toISOString(),
              type: "boot",
              slot: activeSlot,
              generation,
              summary: `Slot "${activeSlot}" (gen ${generation}) booted healthy (pid=${spawnedPid})`,
            });
          }
          this.emitStatus();
          return;
        }
      } else if (
        this.childHealthy &&
        Date.now() - lastFreshHeartbeatAt > this.config.heartbeatStaleMs
      ) {
        this.log("Heartbeat missing, invalid, or stale. Restarting.");
        this.appendLog("\n[watchdog] Heartbeat missing, invalid, or stale.\n");
        child.kill("SIGKILL");
      }
    }, this.config.heartbeatPollMs);
    this.pollTimer.unref();

    child.once("exit", (code, signal) => {
      if (this.child === child) {
        this.child = undefined;
        this.childStartedAt = null;
      }
      this.clearTimers();
      if (this.stopping) return;

      this.handleChildExit(code, signal, activeSlot, generation);
    });
  }

  private handleChildExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    exitedSlot: SlotName,
    exitedGeneration: number,
  ): void {
    const exitDesc = signal !== null ? `signal ${signal}` : `exit code ${String(code)}`;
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
        const target =
          this.state.lastKnownGoodSlot !== exitedSlot
            ? this.state.lastKnownGoodSlot
            : oppositeSlot(exitedSlot);
        this.executeSwap(exitedSlot, target, action.reason);
        return;
      }
      this.state = {
        ...this.state,
        generation: this.state.generation + 1,
        updatedAt: Date.now(),
      };
      writeJsonAtomic(this.paths.deployStatePath, this.state);
      this.spawnActiveSlot();
      return;
    }

    // 1. Intentional blue/green swap request from agent tool
    if (code === SWAP_EXIT_CODE) {
      const flag = readJsonIfExists<RestartFlagPayload>(this.paths.restartFlagPath);
      if (flag !== undefined) {
        removeFileIfExists(this.paths.restartFlagPath);
        this.executeSwap(exitedSlot, flag.targetSlot, flag.reason);
        return;
      }
    }

    // 2. Failed boot during swap -> instant atomic rollback!
    const failedDuringBoot = !this.childHealthy;
    const canRollback =
      this.pendingSwap !== undefined || this.state.lastKnownGoodSlot !== exitedSlot;

    if (failedDuringBoot && canRollback) {
      const restoreSlot = this.pendingSwap?.fromSlot ?? this.state.lastKnownGoodSlot;
      const reason = `Slot "${exitedSlot}" failed during boot (${exitDesc}).`;

      this.captureCrashLog(`[WATCHDOG ROLLBACK] ${reason}`);
      removeFileIfExists(this.paths.swapSuccessNoticePath);

      const notice: RollbackNotice = {
        failedSlot: exitedSlot,
        restoredSlot: restoreSlot,
        failedGeneration: exitedGeneration,
        reason,
        crashLogPath: this.paths.lastCrashLogPath,
        rolledBackAt: Date.now(),
      };
      writeJsonAtomic(this.paths.rollbackNoticePath, notice);

      this.pendingSwap = undefined;
      this.state = {
        ...this.state,
        activeSlot: restoreSlot,
        generation: this.state.generation + 1,
        updatedAt: Date.now(),
      };
      writeJsonAtomic(this.paths.deployStatePath, this.state);

      this.log(
        `ROLLBACK: switching symlink back to "${restoreSlot}" (gen ${this.state.generation}).`,
      );
      appendWatchdogAudit(this.paths.dataDir, {
        timestamp: new Date().toISOString(),
        type: "rollback",
        slot: restoreSlot,
        generation: this.state.generation,
        summary: `Rollback ${exitedSlot} -> ${restoreSlot}: ${reason}`,
        details: { failedSlot: exitedSlot, restoredSlot: restoreSlot, reason },
      });
      this.spawnActiveSlot();
      return;
    }

    // 3. Ordinary crash of lastKnownGoodSlot -> restart with capped exponential backoff
    this.consecutiveCrashes += 1;
    this.captureCrashLog(`[WATCHDOG CRASH] Slot "${exitedSlot}" exited (${exitDesc}).`);
    this.emitStatus();

    const backoffMs = Math.min(
      this.config.maxBackoffMs,
      this.config.initialBackoffMs * 2 ** (this.consecutiveCrashes - 1),
    );
    this.log(`Restarting "${exitedSlot}" in ${backoffMs}ms (crash #${this.consecutiveCrashes})...`);

    this.restartTimer = setTimeout(() => {
      this.state = {
        ...this.state,
        generation: this.state.generation + 1,
        updatedAt: Date.now(),
      };
      writeJsonAtomic(this.paths.deployStatePath, this.state);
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

  if (dashboardPort > 0) {
    dashboard = createDashboardServer(supervisor, { host: dashboardHost, port: dashboardPort });
    void dashboard.start().then((addr) => {
      console.log(`[watchdog] Dashboard listening at http://${addr.host}:${addr.port}`);
    });
  }

  const handleSignal = (sig: NodeJS.Signals) => {
    console.log(`[watchdog] Received ${sig}, shutting down...`);
    void Promise.all([supervisor.stop(), dashboard?.stop()]).finally(() => process.exit(0));
  };

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));

  supervisor.start();
}
