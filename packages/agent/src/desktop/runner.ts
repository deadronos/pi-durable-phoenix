import { spawn } from "node:child_process";
import type { DesktopRunResult, DesktopRunner } from "./types.ts";

/** A hung `xdotool`/`scrot` used to wedge the whole tool call; 30 s is generous for a keystroke. */
export const RUN_TIMEOUT_MS = 30_000;
/** Output beyond this is dropped: a runaway `--repeat` must not fill memory. */
export const RUN_MAX_OUTPUT_BYTES = 1_048_576;

/** Keep at most `maxBytes` of collected output; the rest is dropped, not buffered. */
function appendCapped(current: string, chunk: Buffer, maxBytes: number): string {
  const remaining = maxBytes - current.length;
  if (remaining <= 0) return current;
  return current + chunk.subarray(0, remaining).toString("utf8");
}

/**
 * `spawn`-based runner. The limits are parameters so a test can prove them without waiting 30 s.
 */
export function createDesktopRunner(
  limits: { timeoutMs?: number; maxOutputBytes?: number } = {},
): DesktopRunner {
  const timeoutMs = limits.timeoutMs ?? RUN_TIMEOUT_MS;
  const maxOutputBytes = limits.maxOutputBytes ?? RUN_MAX_OUTPUT_BYTES;
  return (command, args, env, stdin) =>
    new Promise((resolve) => {
      const child = spawn(command, args, {
        env: { ...process.env, ...env },
        stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      timer.unref();
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout = appendCapped(stdout, chunk, maxOutputBytes);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = appendCapped(stderr, chunk, maxOutputBytes);
      });
      if (stdin !== undefined) {
        child.stdin?.on("error", () => {
          // The child may exit before reading stdin; the exit code tells the story.
        });
        child.stdin?.end(stdin);
      }
      const finish = (result: DesktopRunResult) => {
        clearTimeout(timer);
        resolve(result);
      };
      child.on("error", (err) => finish({ code: 127, stdout, stderr: `${stderr}${String(err)}` }));
      child.on("close", (code) =>
        finish(
          timedOut
            ? {
                code: 124,
                stdout,
                stderr:
                  `${stderr}${command} timed out after ${String(timeoutMs)}ms and was killed`.trim(),
              }
            : { code: code ?? 0, stdout, stderr },
        ),
      );
    });
}
