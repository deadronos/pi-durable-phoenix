/**
 * Keeping the process healthy around the edges of a boot and a shutdown (#113).
 *
 * Three rules, each one learned from a real failure:
 *
 * - a teardown step that throws must not stop the next one (a half-closed runtime used to hold the
 *   slot it was shutting down);
 * - work that starts *after* boot succeeded must not be able to turn into "Fatal boot error"
 *   (post-boot notices carry a wake-up delayed by up to an hour);
 * - a failure that arrives while shutdown is running must not overwrite the exit code, because
 *   that code is how a swap, a rollback or a crash restart is requested (#88).
 */

import { redactText } from "@pi-phoenix/core";

/**
 * The text of an error for a log line: its stack when it has one, and redacted either way.
 *
 * The message alone is not enough (#113 review): the watchdog copies the child's output into
 * `last-crash.log` and the rollback notice feeds the tail of that file back to the agent, so a fatal
 * that logged one line left the next boot with `x is not a function` and no `file:line`. Redaction is
 * pattern-on-text, so a stack is safe to pass through it.
 */
export function redactedErrorText(error: unknown): string {
  return redactText(error instanceof Error ? (error.stack ?? error.message) : String(error));
}

/** The default logger of the guarded helpers: same redaction rule as the `fatal` handler. */
function logFailure(message: string, error: unknown): void {
  console.error(message, redactedErrorText(error));
}

/** Run one teardown step, swallowing its failure: a half-closed subsystem must not block the rest. */
export async function guardedStep(
  label: string,
  step: (() => Promise<void> | void) | undefined,
  log: (message: string, error: unknown) => void = logFailure,
): Promise<void> {
  if (step === undefined) return;
  try {
    await step();
  } catch (error) {
    log(`[pi-phoenix] ${label} failed during shutdown (ignored):`, error);
  }
}

/**
 * Run work that must not decide the boot outcome. `handlePostBootNotices()` awaits durable tasks —
 * including a wake-up queued for up to an hour — so awaiting it inside `main()` meant a rejected
 * task reported "Fatal boot error" and `process.exit(1)` on an agent that had booted fine.
 */
export function runDetached(
  label: string,
  work: () => Promise<void>,
  log: (message: string, error: unknown) => void = logFailure,
): void {
  // The wrapper turns a synchronous throw into a rejection too: `work()` throwing before its first
  // `await` would otherwise escape into the caller's boot catch, which is the bug this prevents.
  void (async () => {
    await work();
  })().catch((error: unknown) => {
    log(`[pi-phoenix] ${label} failed after boot (ignored):`, error);
  });
}

/** How long a graceful shutdown may take before the process is forced out. */
export const SHUTDOWN_DEADLINE_MS = 4_000;

/**
 * The hard deadline of a graceful shutdown: exit with `exitCode` if a teardown step parks.
 *
 * Deliberately **ref'd**. An `unref()`'d timer only fires while something else holds the event loop
 * open, so a step parked on a promise would drain the loop and let Node exit **0** — the one code
 * that is indistinguishable from a clean stop/restart, which is what the deadline exists to prevent
 * (#113 review). `shutdown()` clears it in its `finally` on the happy path, so a ref'd timer costs
 * nothing there.
 */
export function scheduleForceExit(
  exitCode: number,
  timeoutMs: number = SHUTDOWN_DEADLINE_MS,
): NodeJS.Timeout {
  return setTimeout(() => {
    console.warn(`[pi-phoenix] Graceful shutdown timed out; forcing exit(${String(exitCode)}).`);
    process.exit(exitCode);
  }, timeoutMs);
}

/** Who owns the process exit code, and from which moment (#88, #113 review). */
export type ExitPlan = {
  /** True once the shutdown path has started; from then on it owns the exit code. */
  isShuttingDown: () => boolean;
  /** The code this process has decided on; `0` means nothing has decided yet. */
  decidedExitCode: () => number;
  /**
   * Decide the exit code *before* shutdown starts. `onSwapRequested` needs this: it writes
   * `restart.flag` and only then defers `shutdown(SWAP_EXIT_CODE)` by 350 ms, and a fatal error in
   * that window used to exit 1 — the watchdog only swaps on `SWAP_EXIT_CODE`, so it crash-restarted
   * and the swap was lost (#113 review, both halves).
   */
  latch: (exitCode: number) => void;
  /** Begin the one shutdown; `false` when one is already running. */
  begin: (exitCode: number) => boolean;
};

export function createExitPlan(): ExitPlan {
  let shuttingDown = false;
  let decided = 0;
  return {
    isShuttingDown: () => shuttingDown,
    decidedExitCode: () => decided,
    latch: (exitCode) => {
      if (!shuttingDown) decided = exitCode;
    },
    begin: (exitCode) => {
      if (shuttingDown) return false;
      shuttingDown = true;
      // A latched code is already published (`restart.flag` exists on disk), so it wins: nothing
      // that happens after the decision may reclassify a swap as a clean stop or a crash.
      if (decided === 0) decided = exitCode;
      return true;
    },
  };
}

export type FatalHandlerDeps = {
  /** True once the shutdown path has started; from then on it owns the exit code. */
  isShuttingDown: () => boolean;
  /** The decided code (`SWAP_EXIT_CODE` in the swap window and during shutdown), `0` if none. */
  decidedExitCode: () => number;
  /** Begin a graceful shutdown. Idempotent: a second call is a no-op. */
  shutdown: (exitCode: number) => void | Promise<void>;
  log: (message: string, error: unknown) => void;
};

/**
 * Build the `unhandledRejection` / `uncaughtException` handler.
 *
 * Before shutdown began a fatal error is a crash: report it and start an orderly shutdown with
 * exit code 1 — unless a code is already decided, which is the swap window, where 1 would cancel the
 * deploy. After shutdown began the code is settled — a swap must still happen — so the handler only
 * records the error and leaves the exit to the shutdown path, which has its own deadline
 * (`index.ts`). That is the #88 lesson: anything that can change the exit code can silently cancel a
 * deploy.
 */
export function createFatalHandler(
  deps: FatalHandlerDeps,
): (error: unknown, origin: string) => void {
  return (error, origin) => {
    if (deps.isShuttingDown()) {
      deps.log(
        `[pi-phoenix] ${origin} after shutdown began (exit code ${String(deps.decidedExitCode())} preserved):`,
        error,
      );
      return;
    }
    const decided = deps.decidedExitCode();
    if (decided !== 0) {
      deps.log(
        `[pi-phoenix] Fatal ${origin} with exit code ${String(decided)} already decided (not overriding it):`,
        error,
      );
      void deps.shutdown(decided);
      return;
    }
    deps.log(`[pi-phoenix] Fatal ${origin}:`, error);
    void deps.shutdown(1);
  };
}
