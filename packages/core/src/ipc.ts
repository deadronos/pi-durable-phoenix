import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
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

export interface RebuildRequest {
  id: string;
  ref: string;
  reason: string;
  resyncSlots: boolean;
  /**
   * Not proof of anything by itself: the container writes `true` when it *requests* a rebuild, so a
   * request queued by `/rebuild` or `phoenix_request_rebuild` carries this field before the owner
   * has approved. The real gate is the host broker, which refuses to run a request whose digest was
   * not approved in a host terminal (#121 review — the name overstates it, the check is the digest).
   */
  approvedByOwner: true;
  requestedAt: number;
  requestedFromSlot: SlotName;
  requestedFromGeneration: number;
}

export interface RebuildResult {
  id: string;
  status: "succeeded" | "rolled_back" | "rejected" | "failed";
  ref: string;
  resolvedSha?: string;
  summary: string;
  completedAt: number;
}

const VALID_GIT_REF = /^[a-zA-Z0-9._/-]{1,80}$/;

export function isValidGitRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!VALID_GIT_REF.test(trimmed)) return false;
  if (trimmed.startsWith("-") || trimmed.startsWith("/") || trimmed.endsWith("/")) return false;
  if (trimmed.includes("..") || trimmed.includes("//") || trimmed.endsWith(".lock")) return false;
  return true;
}

/**
 * A turn queued to run once the process is back up. Written by
 * `phoenix_queue_wakeup`, consumed (and deleted) by `handlePostBootNotices`.
 */
export interface WakeupNotice {
  prompt: string;
  reason?: string;
  requestedAt: number;
  /** Optional delay after boot before the turn runs. */
  delaySeconds?: number;
  requestedBy?: string;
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
  wakeupNoticePath: string;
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
    wakeupNoticePath: join(dataDir, "wake-up.json"),
  };
}

export function oppositeSlot(slot: SlotName): SlotName {
  return slot === "blue" ? "green" : "blue";
}

/**
 * Write `content` to `filePath` atomically: unique temp file in the same directory, then rename.
 *
 * The temp name carries a `randomUUID()` and the file is opened with `{ flag: "wx" }`
 * (`O_CREAT | O_EXCL`). A pid+timestamp name could collide for two writes inside the same
 * millisecond, and a plain write on an existing temp path would truncate the other writer's bytes
 * mid-flight; exclusive open makes the second writer fail loudly instead (#123).
 */
export function writeFileAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(tmpPath, "wx");
  try {
    writeFileSync(fd, content, { encoding: "utf8" });
    closeSync(fd);
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // The write or close already failed; clean up the temp file we exclusively created.
    }
    rmSync(tmpPath, { force: true });
    throw error;
  }
  try {
    renameSync(tmpPath, filePath);
  } catch (error) {
    // #146 review P2-2: a failed rename used to leave the temp file behind (in the target's
    // directory, so it accumulated next to the live file rather than in /tmp).
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

export function writeJsonAtomic(filePath: string, value: unknown): void {
  writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export interface RebuildRequestInput {
  ref: string;
  reason?: string;
  slot: SlotName;
  generation: number;
  resyncSlots?: boolean;
  now?: number;
}

export interface QueuedRebuildRequest {
  request: RebuildRequest;
  path: string;
  /** sha256 over the exact bytes written; the host broker's `--approve` takes this value. */
  digest: string;
}

/**
 * Write `rebuild-request.json` for the host deploy broker. The request is inert until the owner
 * runs `host-deploy-broker --approve <id> <digest>` on the host: the broker additionally checks
 * that the file still hashes to the approved digest, so queueing never rebuilds on its own (#121).
 */
export function writeRebuildRequest(
  brokerDir: string,
  input: RebuildRequestInput,
): QueuedRebuildRequest {
  const ref = input.ref.trim();
  if (!isValidGitRef(ref)) {
    throw new Error(
      `Invalid git ref "${input.ref}". Must match ^[a-zA-Z0-9._/-]{1,80}$ without "..", leading "-", or ".lock".`,
    );
  }
  const now = input.now ?? Date.now();
  const request: RebuildRequest = {
    id: `rebuild-${String(now)}-${randomBytes(4).toString("hex")}`,
    ref,
    reason: input.reason?.trim() || "Owner-requested rebuild",
    resyncSlots: input.resyncSlots ?? true,
    approvedByOwner: true,
    requestedAt: now,
    requestedFromSlot: input.slot,
    requestedFromGeneration: input.generation,
  };
  const path = join(brokerDir, "rebuild-request.json");
  writeJsonAtomic(path, request);
  const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
  return { request, path, digest };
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
