import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { writeJsonAtomic } from "./files.ts";

export interface DeployLockOwner {
  pid: number;
  host?: string;
  startedAt?: number;
}

export interface DeployLockOptions {
  pid?: number;
  /** Liveness probe for a recorded owner PID. Defaults to `process.kill(pid, 0)`. */
  isAlive?: (pid: number) => boolean;
  now?: () => number;
  /** A lock directory with no owner file younger than this is treated as held, not stale. */
  graceMs?: number;
  host?: string;
  /** How long to keep retrying while another process is recovering or claiming the lock. */
  retryBudgetMs?: number;
  /** Delay between those retries (the API is synchronous, so this is a blocking sleep). */
  retryDelayMs?: number;
  /**
   * Test seam, called once per attempt *after* the current owner was judged stale and before the
   * lock path is mutated. Two real processes rendezvous here in
   * `packages/watchdog/test/deploy-lock-race.test.ts` to prove that steal-and-claim is one
   * critical section.
   */
  onDetectStale?: (attempt: number) => void;
}

export interface DeployLock {
  path: string;
  /** Set when a lock left behind by a dead process had to be removed. */
  recoveredStaleOwner: DeployLockOwner | null;
  release(): void;
}

const LOCK_OWNER_FILE = "owner.json";
/** Sibling of the lock directory: removing a stale lock must not remove the mutex guarding it. */
const RECOVERY_SUFFIX = ".recovery";

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLockOwner(dir: string): DeployLockOwner | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, LOCK_OWNER_FILE), "utf8")) as DeployLockOwner;
    if (typeof parsed?.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeLockOwner(dir: string, owner: DeployLockOwner): void {
  writeJsonAtomic(join(dir, LOCK_OWNER_FILE), owner);
}

/** Age of a lock directory; infinite when it does not exist (i.e. it is not stale, it is gone). */
function lockAgeMs(dir: string, now: () => number): number {
  try {
    return now() - statSync(dir).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * Blocking sleep: `acquireDeployLock` is synchronous (the broker calls it from a top-level
 * `--approve` run), so backoff cannot be a promise. `Atomics.wait` on a throwaway buffer is the
 * one portable way to sleep without spinning the CPU.
 */
function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Take the single-deploy lock (#110).
 *
 * `mkdir` is the atomic primitive — it fails with EEXIST for everyone but one caller — but a
 * directory alone cannot tell a crashed deploy from a running one, so the owner PID is written
 * inside it and a lock whose owner is gone is recovered.
 *
 * The recovery is the dangerous part, and the first version got it wrong: two processes that both
 * read the same dead PID both removed the lock, and the second removal deleted the *first*
 * process's fresh lock, leaving two owners. So:
 *
 * 1. **Steal and claim are one critical section** (`<lockPath>.recovery`, itself a `mkdir` mutex).
 *    The stale read, the removal, the `mkdir` and the owner write all happen while holding it.
 *    A contender that arrives in the window sees the mutex and *retries* — it never steals.
 * 2. **Ownership is verified by reading `owner.json` back** after claiming; a mismatch retries
 *    within the budget instead of proceeding.
 * 3. **`release()` only removes a lock it still owns** — an unconditional `rmSync` could delete a
 *    lock that was recovered from us.
 */
export function acquireDeployLock(lockPath: string, options: DeployLockOptions = {}): DeployLock {
  const pid = options.pid ?? process.pid;
  const isAlive = options.isAlive ?? defaultIsAlive;
  const now = options.now ?? Date.now;
  const graceMs = options.graceMs ?? 10_000;
  const retryBudgetMs = options.retryBudgetMs ?? 2_000;
  const retryDelayMs = options.retryDelayMs ?? 2;
  const host = options.host ?? hostname();
  const recoveryPath = `${lockPath}${RECOVERY_SUFFIX}`;
  const deadline = now() + retryBudgetMs;
  let recoveredStaleOwner: DeployLockOwner | null = null;

  const owned = (): boolean => readLockOwner(lockPath)?.pid === pid;

  const makeLock = (): DeployLock => ({
    path: lockPath,
    recoveredStaleOwner,
    release() {
      // Never delete a lock this process no longer owns: it may have been recovered from us.
      if (!owned()) return;
      rmSync(lockPath, { recursive: true, force: true });
    },
  });

  /** Create the lock and confirm the owner file actually says so. Null = someone else won. */
  const claim = (): DeployLock | null => {
    try {
      mkdirSync(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
      throw error;
    }
    writeLockOwner(lockPath, { pid, host, startedAt: now() });
    return owned() ? makeLock() : null;
  };

  /**
   * Move the stale lock aside and claim the path — the caller must hold the recovery mutex.
   *
   * `rename` instead of `rmSync` on purpose: a `claim()` running on the fast path (no mutex) can
   * create the lock between our re-read and our mutation, and deleting it in place would let both
   * processes hold. A rename carries whatever is actually there into quarantine, where we can read
   * its owner and put a live one back.
   */
  const stealLock = (): DeployLock | null => {
    // Re-read inside the critical section: the owner may have changed while we queued for it.
    const owner = readLockOwner(lockPath);
    if (owner !== null && isAlive(owner.pid)) return null;
    if (owner === null && lockAgeMs(lockPath, now) < graceMs) return null;

    const quarantine = `${lockPath}.stolen-${randomUUID()}`;
    try {
      renameSync(lockPath, quarantine);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // Released (or already recovered) between the read and the rename: just take it.
      return claim();
    }
    try {
      const moved = readLockOwner(quarantine);
      if (moved !== null && moved.pid !== pid && isAlive(moved.pid)) {
        // We grabbed a *live* lock. Put it back if the path is still free and back off.
        try {
          renameSync(quarantine, lockPath);
        } catch {
          // Somebody claimed the path in the meantime; never clobber the new owner.
        }
        return null;
      }
      recoveredStaleOwner = moved;
      return claim();
    } finally {
      rmSync(quarantine, { recursive: true, force: true });
    }
  };

  const enterRecovery = (): boolean => {
    try {
      mkdirSync(recoveryPath);
      writeLockOwner(recoveryPath, { pid, host, startedAt: now() });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const holder = readLockOwner(recoveryPath);
    if (holder !== null && isAlive(holder.pid)) return false;
    // A recovery mutex left behind by a dead process must not block deploys forever.
    if (holder === null && lockAgeMs(recoveryPath, now) < graceMs) return false;
    rmSync(recoveryPath, { recursive: true, force: true });
    return false;
  };

  const leaveRecovery = (): void => {
    if (readLockOwner(recoveryPath)?.pid === pid) {
      rmSync(recoveryPath, { recursive: true, force: true });
    }
  };

  for (let attempt = 0; ; attempt += 1) {
    const direct = claim();
    if (direct !== null) return direct;

    const owner = readLockOwner(lockPath);
    if (owner !== null && owner.pid === pid) {
      // Our own lock, seen again after a transient read-back failure or a displaced-and-restored
      // lock: re-verify and continue rather than denying ourselves.
      return makeLock();
    }
    if (owner !== null && isAlive(owner.pid)) {
      throw new Error(
        `Another deploy (pid ${String(owner.pid)} on ${owner.host ?? "this host"}) holds ${lockPath}.`,
      );
    }
    const stale = owner !== null || lockAgeMs(lockPath, now) >= graceMs;
    if (stale) {
      options.onDetectStale?.(attempt);
      if (enterRecovery()) {
        try {
          const stolen = stealLock();
          if (stolen !== null) return stolen;
        } finally {
          leaveRecovery();
        }
      }
    }

    if (now() >= deadline) {
      throw new Error(
        owner === null
          ? `${lockPath} is held but its owner file is not written yet.`
          : `Could not acquire ${lockPath}; another deploy is recovering it.`,
      );
    }
    sleepSync(retryDelayMs);
  }
}
