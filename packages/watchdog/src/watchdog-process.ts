import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { HeartbeatPayload, SlotName } from "./state.ts";

export function isHeartbeatFresh(input: {
  child: ChildProcess | undefined;
  childStartedAt: number | null;
  activeSlot: SlotName;
  generation: number;
  heartbeat: HeartbeatPayload | undefined;
  heartbeatStaleMs: number;
  now?: number;
}): input is typeof input & { heartbeat: HeartbeatPayload } {
  const { child, childStartedAt, activeSlot, generation, heartbeat, heartbeatStaleMs } = input;
  const now = input.now ?? Date.now();
  return (
    child?.pid !== undefined &&
    child.exitCode === null &&
    child.signalCode === null &&
    childStartedAt !== null &&
    heartbeat?.status === "ready" &&
    heartbeat.pid === child.pid &&
    heartbeat.slot === activeSlot &&
    heartbeat.generation === generation &&
    heartbeat.ts >= childStartedAt &&
    heartbeat.ts <= now &&
    now - heartbeat.ts <= heartbeatStaleMs
  );
}

export function resolveSlotEntrypoint(liveDir: string, configuredEntrypoint: string): string {
  if (existsSync(join(liveDir, configuredEntrypoint))) {
    return configuredEntrypoint;
  }
  if (existsSync(join(liveDir, "packages/agent/src/index.ts"))) {
    return "packages/agent/src/index.ts";
  }
  return "src/index.ts";
}

export function spawnSlotChild(input: {
  liveDir: string;
  stagingDir: string;
  activeSlot: SlotName;
  generation: number;
  entrypoint: string;
  currentLink: string;
  dataDir: string;
  extraEnv?: NodeJS.ProcessEnv;
}): ChildProcess {
  return spawn(process.execPath, [input.entrypoint], {
    cwd: input.currentLink,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      ...input.extraEnv,
      PHOENIX_SLOT: input.activeSlot,
      PHOENIX_GENERATION: String(input.generation),
      PHOENIX_LIVE_DIR: input.liveDir,
      PHOENIX_STAGING_DIR: input.stagingDir,
      PHOENIX_DATA_DIR: input.dataDir,
    },
  });
}

export function wireChildOutput(
  child: ChildProcess,
  onOutput: (text: string) => void,
  silent: boolean,
): void {
  const forward = (stream: NodeJS.WriteStream) => (buf: Buffer) => {
    const text = buf.toString("utf8");
    onOutput(text);
    if (!silent) stream.write(text);
  };
  child.stdout?.on("data", forward(process.stdout));
  child.stderr?.on("data", forward(process.stderr));
}

export function terminateChildWithEscalation(
  child: ChildProcess,
  options: {
    isActive: () => boolean;
    timeoutMs?: number;
    onEscalate?: (timeoutMs: number) => void;
  },
): void {
  const timeoutMs = options.timeoutMs ?? 5_000;
  child.kill("SIGTERM");
  const killTimer = setTimeout(() => {
    if (options.isActive() && child.exitCode === null) {
      options.onEscalate?.(timeoutMs);
      child.kill("SIGKILL");
    }
  }, timeoutMs);
  killTimer.unref();
  child.once("exit", () => clearTimeout(killTimer));
}

export async function stopChildGracefully(
  child: ChildProcess | undefined,
  timeoutMs = 3_000,
): Promise<void> {
  if (child === undefined || child.exitCode !== null) {
    return;
  }

  await new Promise<void>((resolveStop) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(killTimer);
      child.off("exit", finish);
      child.off("error", finish);
      resolveStop();
    };
    const killTimer = setTimeout(() => {
      child.kill("SIGKILL");
      finish();
    }, timeoutMs);
    killTimer.unref();

    child.once("exit", finish);
    child.once("error", finish);
    child.kill("SIGTERM");
  });
}
