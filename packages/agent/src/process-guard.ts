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

/** Run one teardown step, swallowing its failure: a half-closed subsystem must not block the rest. */
export async function guardedStep(
  label: string,
  step: (() => Promise<void> | void) | undefined,
  log: (message: string, error: unknown) => void = (message, error) => {
    console.error(message, error);
  },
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
  log: (message: string, error: unknown) => void = (message, error) => {
    console.error(message, error);
  },
): void {
  // The wrapper turns a synchronous throw into a rejection too: `work()` throwing before its first
  // `await` would otherwise escape into the caller's boot catch, which is the bug this prevents.
  void (async () => {
    await work();
  })().catch((error: unknown) => {
    log(`[pi-phoenix] ${label} failed after boot (ignored):`, error);
  });
}

export type FatalHandlerDeps = {
  /** True once the shutdown path has started; from then on it owns the exit code. */
  isShuttingDown: () => boolean;
  /** The exit code the shutdown path chose (`SWAP_EXIT_CODE` when a swap is in flight). */
  shutdownExitCode: () => number;
  /** Begin a graceful shutdown. Idempotent: a second call is a no-op. */
  shutdown: (exitCode: number) => void | Promise<void>;
  /** `process.exit`, injected so a test can observe the decision. */
  exit: (code: number) => void;
  log: (message: string, error: unknown) => void;
};

/**
 * Build the `unhandledRejection` / `uncaughtException` handler.
 *
 * Before shutdown began a fatal error is a crash: report it and start an orderly shutdown with
 * exit code 1. After it began the code is already decided — a swap must still happen — so the
 * handler only records the error and leaves the exit to the shutdown path, which has its own
 * deadline (`index.ts`). That is the #88 lesson: anything that can change the exit code can
 * silently cancel a deploy.
 */
export function createFatalHandler(
  deps: FatalHandlerDeps,
): (error: unknown, origin: string) => void {
  return (error, origin) => {
    if (deps.isShuttingDown()) {
      deps.log(
        `[pi-phoenix] ${origin} after shutdown began (exit code ${String(deps.shutdownExitCode())} preserved):`,
        error,
      );
      return;
    }
    deps.log(`[pi-phoenix] Fatal ${origin}:`, error);
    void deps.shutdown(1);
  };
}
