import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

const CLI_CACHE_TTL_MS = 60_000;

/**
 * The two pieces of mutable state this module used to keep as module-level singletons — the PATH
 * probe cache and the running `opencode auth` child — now live in one instance (#122). Process-wide
 * state leaked across tests: a cached "CLI is present" answer from one test decided the next one's
 * result, and a child started by one test was still "running" for every later test in the process.
 *
 * {@link createOpenCodeAuthRuntime} is the seam: a caller that wants isolation (a test, or a second
 * dashboard in the same process) creates its own. The instance below is the dashboard's.
 */
export interface OpenCodeAuthRuntime {
  /** PATH probe, cached for {@link CLI_CACHE_TTL_MS} per instance. */
  isCliAvailable(): boolean;
  /** Start `opencode auth <subcommand>`, refusing while this instance's previous child still runs. */
  startCli(
    subcommand: "login" | "list",
    onLine: (line: string) => void,
  ): { started: boolean; statusCode?: number; error?: string };
}

export function createOpenCodeAuthRuntime(
  options: { env?: NodeJS.ProcessEnv; now?: () => number } = {},
): OpenCodeAuthRuntime {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  let cachedCliAvailable: { value: boolean; checkedAt: number } | undefined;
  let activeCliChild: ChildProcess | undefined;

  function isCliAvailable(): boolean {
    const checkedAt = now();
    if (
      cachedCliAvailable !== undefined &&
      checkedAt - cachedCliAvailable.checkedAt < CLI_CACHE_TTL_MS
    ) {
      return cachedCliAvailable.value;
    }
    const pathDirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
    let available = false;
    for (const dir of pathDirs) {
      const candidate = join(dir, "opencode");
      try {
        accessSync(candidate, constants.X_OK);
        available = true;
        break;
      } catch {
        // Not in this PATH directory
      }
    }
    cachedCliAvailable = { value: available, checkedAt };
    return available;
  }

  function startCli(
    subcommand: "login" | "list",
    onLine: (line: string) => void,
  ): { started: boolean; statusCode?: number; error?: string } {
    if (activeCliChild !== undefined && activeCliChild.exitCode === null) {
      return {
        started: false,
        statusCode: 409,
        error: "An `opencode auth` process is already running.",
      };
    }

    if (!isCliAvailable()) {
      return {
        started: false,
        statusCode: 400,
        error:
          "The `opencode` CLI is not installed in this container. Either paste your OpenCode API key above, or install it via `curl -fsSL https://opencode.ai/install | bash`.",
      };
    }

    const child = spawn("opencode", ["auth", subcommand], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    activeCliChild = child;

    const timeout = setTimeout(() => {
      if (activeCliChild === child && child.exitCode === null) {
        onLine("[opencode-auth] Timed out after 120s; terminating process.");
        child.kill("SIGKILL");
      }
    }, 120_000);
    timeout.unref();

    onLine(`[opencode-auth] Running: opencode auth ${subcommand}`);

    const forward = (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) {
        if (line.length > 0) onLine(`[opencode-auth] ${line}`);
      }
    };

    let finished = false;
    const cleanup = () => {
      clearTimeout(timeout);
      if (activeCliChild === child) {
        activeCliChild = undefined;
      }
    };

    child.stdout?.on("data", forward);
    child.stderr?.on("data", forward);
    child.once("error", (err) => {
      if (finished) return;
      finished = true;
      cleanup();
      onLine(`[opencode-auth] Failed to start opencode CLI: ${err.message}`);
    });
    child.once("exit", (code) => {
      if (finished) return;
      finished = true;
      cleanup();
      onLine(`[opencode-auth] Process exited with code ${String(code)}.`);
    });

    return { started: true };
  }

  return { isCliAvailable, startCli };
}

/** The dashboard's process-wide instance; a test that needs isolation calls the factory instead. */
export const openCodeAuth = createOpenCodeAuthRuntime();

export function isOpenCodeCliAvailable(): boolean {
  return openCodeAuth.isCliAvailable();
}

/** Delegates to the process-wide runtime; see {@link createOpenCodeAuthRuntime} for isolation. */
export function startOpenCodeAuthCli(
  subcommand: "login" | "list",
  onLine: (line: string) => void,
): { started: boolean; statusCode?: number; error?: string } {
  return openCodeAuth.startCli(subcommand, onLine);
}
