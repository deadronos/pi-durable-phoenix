import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapSlots } from "./bootstrap.ts";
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
  templateAgentDir?: string;
  entrypoint?: string;
  bootGraceMs?: number;
  heartbeatPollMs?: number;
  heartbeatStaleMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  extraEnv?: NodeJS.ProcessEnv;
  silent?: boolean;
}

interface PendingSwap {
  fromSlot: SlotName;
  toSlot: SlotName;
  reason: string;
  generation: number;
}

const MAX_LOG_CHARS = 24_000;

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
  private pendingSwap: PendingSwap | undefined;
  private logBuffer = "";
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
      options.templateAgentDir !== undefined &&
      (!existsSync(this.paths.blueDir) || !existsSync(this.paths.greenDir))
    ) {
      bootstrapSlots({
        runtimeDir: this.paths.runtimeDir,
        templateAgentDir: options.templateAgentDir,
      });
    }

    mkdirSync(this.paths.dataDir, { recursive: true });
    this.state = loadOrInitDeployState(this.paths);
    switchCurrentSymlink(this.paths, this.state.activeSlot);
  }

  getDeployState(): DeployState {
    return { ...this.state };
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

  private log(message: string): void {
    if (!this.config.silent) {
      console.log(`[watchdog] ${message}`);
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
  }

  private captureCrashLog(header: string): void {
    const content = `${header}\nTimestamp: ${new Date().toISOString()}\n\n${this.logBuffer.trim() || "(no output captured)"}\n`;
    writeFileSync(this.paths.lastCrashLogPath, content, "utf8");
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
    this.logBuffer = "";

    this.log(
      `Spawning slot="${activeSlot}" (gen ${generation}) cwd=${this.paths.currentLink} entry=${this.config.entrypoint}`,
    );

    const child = spawn(process.execPath, [this.config.entrypoint], {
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
      if (hb === undefined) return;

      if (hb.pid === spawnedPid && hb.generation === generation && hb.slot === activeSlot) {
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
            this.pendingSwap = undefined;
          } else {
            this.log(`Slot "${activeSlot}" (gen ${generation}) is healthy (pid=${spawnedPid}).`);
          }
          return;
        }

        const ageMs = Date.now() - hb.ts;
        if (ageMs > this.config.heartbeatStaleMs) {
          this.log(`Heartbeat stale (${ageMs}ms > ${this.config.heartbeatStaleMs}ms). Restarting.`);
          this.appendLog(`\n[watchdog] Heartbeat stale (${ageMs}ms).\n`);
          child.kill("SIGKILL");
        }
      }
    }, this.config.heartbeatPollMs);
    this.pollTimer.unref();

    child.once("exit", (code, signal) => {
      if (this.child === child) {
        this.child = undefined;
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

    // 1. Intentional blue/green swap request
    if (code === SWAP_EXIT_CODE) {
      const flag = readJsonIfExists<RestartFlagPayload>(this.paths.restartFlagPath);
      if (flag !== undefined) {
        removeFileIfExists(this.paths.restartFlagPath);
        const nextGeneration = this.state.generation + 1;
        this.pendingSwap = {
          fromSlot: exitedSlot,
          toSlot: flag.targetSlot,
          reason: flag.reason,
          generation: nextGeneration,
        };
        this.state = {
          ...this.state,
          activeSlot: flag.targetSlot,
          generation: nextGeneration,
          updatedAt: Date.now(),
          lastSwapReason: flag.reason,
          lastSwapAt: Date.now(),
        };
        writeJsonAtomic(this.paths.deployStatePath, this.state);

        const successNotice: SwapSuccessNotice = {
          slot: flag.targetSlot,
          generation: nextGeneration,
          reason: flag.reason,
          swappedAt: Date.now(),
        };
        writeJsonAtomic(this.paths.swapSuccessNoticePath, successNotice);

        this.log(
          `Executing atomic swap: "${exitedSlot}" -> "${flag.targetSlot}" (gen ${nextGeneration}): ${flag.reason}`,
        );
        this.spawnActiveSlot();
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
      this.spawnActiveSlot();
      return;
    }

    // 3. Ordinary crash of lastKnownGoodSlot -> restart with capped exponential backoff
    this.consecutiveCrashes += 1;
    this.captureCrashLog(`[WATCHDOG CRASH] Slot "${exitedSlot}" exited (${exitDesc}).`);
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

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(thisDir, "../../..");
  const runtimeDir = resolve(process.env.PHOENIX_RUNTIME_DIR ?? join(repoRoot, "runtime"));
  const templateAgentDir = resolve(join(repoRoot, "packages/agent"));

  const supervisor = new WatchdogSupervisor({
    runtimeDir,
    templateAgentDir,
    bootGraceMs: parsePositiveInt(process.env.PHOENIX_BOOT_GRACE_MS, 15_000),
    heartbeatStaleMs: parsePositiveInt(process.env.PHOENIX_HEARTBEAT_STALE_MS, 15_000),
  });

  const handleSignal = (sig: NodeJS.Signals) => {
    console.log(`[watchdog] Received ${sig}, stopping child...`);
    void supervisor.stop().finally(() => process.exit(0));
  };

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));

  supervisor.start();
}
