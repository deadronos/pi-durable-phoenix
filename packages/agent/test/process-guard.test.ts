import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createExitPlan,
  createFatalHandler,
  guardedStep,
  redactedErrorText,
  runDetached,
  scheduleForceExit,
} from "../src/process-guard.ts";

const quiet = { log: () => undefined };

/** Capture everything the *default* loggers write — they are the ones the rules apply to. */
async function captureConsoleError(work: () => Promise<void> | void): Promise<string> {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
  };
  try {
    await work();
    // The default loggers are synchronous, but a detached one settles on the microtask queue.
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    console.error = original;
  }
  return lines.join("\n");
}

describe("process guard (#113)", () => {
  it("runs every teardown step even when an earlier one throws", async () => {
    const done: string[] = [];
    const logged: string[] = [];
    await guardedStep(
      "first",
      () => {
        done.push("first");
        throw new Error("storage is gone");
      },
      (message) => logged.push(message),
    );
    await guardedStep(
      "second",
      () => {
        done.push("second");
      },
      (message) => logged.push(message),
    );
    await guardedStep("absent", undefined, (message) => logged.push(message));
    assert.deepEqual(done, ["first", "second"], "a failed step must not skip the rest");
    assert.equal(logged.length, 1);
    assert.match(logged[0] ?? "", /first failed during shutdown/);
  });

  it("reports a rejection and a synchronous throw without rethrowing", async () => {
    const logged: string[] = [];
    runDetached(
      "notices",
      () => Promise.reject(new Error("notice task failed")),
      (message) => logged.push(message),
    );
    runDetached(
      "sync notices",
      () => {
        throw new Error("threw before its first await");
      },
      (message) => logged.push(message),
    );
    // Nothing is awaited: let the two rejections settle on the microtask queue.
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(logged.length, 2, `expected both failures logged, got ${JSON.stringify(logged)}`);
    assert.match(logged[0] ?? "", /failed after boot \(ignored\)/);
    assert.match(logged[1] ?? "", /failed after boot \(ignored\)/);
  });

  it("keeps the stack, and redacts it, in the default teardown logger (#125 rule)", async () => {
    const token = `ghp_${"A1b2C3d4E5f6G7h8I9j0".slice(0, 20)}`;
    const captured = await captureConsoleError(async () => {
      await guardedStep("harness.close", () => {
        throw new Error(`closing after "${token}" failed`);
      });
    });
    assert.match(
      captured,
      /process-guard\.test\.ts:\d+:\d+/,
      `a crash log without a frame is undiagnosable, got: ${captured}`,
    );
    assert.match(captured, /at .*guardedStep|at TestContext/, "the stack keeps its frames");
    assert.doesNotMatch(captured, new RegExp(token), "a stack goes through redaction too");
    assert.match(captured, /\[redacted/, "the secret is masked, not dropped");
  });

  it("keeps a thrown error's stack in redactedErrorText", () => {
    const text = redactedErrorText(new Error("boom"));
    assert.match(text, /^Error: boom/);
    assert.match(text, /process-guard\.test\.ts:\d+:\d+/, "file:line survives");
    assert.equal(redactedErrorText("plain string"), "plain string");
    assert.equal(redactedErrorText(undefined), "undefined");
  });

  it("starts a shutdown with code 1 for a fatal error before anything is decided", () => {
    const calls: number[] = [];
    const fatal = createFatalHandler({
      isShuttingDown: () => false,
      decidedExitCode: () => 0,
      shutdown: (code) => {
        calls.push(code);
      },
      log: quiet.log,
    });
    fatal(new Error("boom"), "uncaughtException");
    assert.deepEqual(calls, [1], "a crash before boot decided anything exits 1");
  });

  it("cannot cancel a swap requested 350 ms earlier (#88)", () => {
    // The real sequence: `onSwapRequested` latches SWAP_EXIT_CODE and defers `shutdown` by 350 ms.
    // A throw inside that window used to call `shutdown(1)`; the watchdog swaps only on the swap
    // code, so it crash-restarted and the deploy was lost (both reviews, P2-3 / finding 4).
    const plan = createExitPlan();
    plan.latch(75);
    const calls: number[] = [];
    const fatal = createFatalHandler({
      isShuttingDown: () => plan.isShuttingDown(),
      decidedExitCode: () => plan.decidedExitCode(),
      shutdown: (code) => {
        calls.push(code);
      },
      log: quiet.log,
    });
    fatal(new Error("socket closed while the swap was being scheduled"), "uncaughtException");
    assert.deepEqual(calls, [75], "the latched swap code must win over the crash default of 1");
    assert.equal(plan.begin(1), true, "the shutdown path still runs");
    assert.equal(plan.decidedExitCode(), 75, "and it does not downgrade the swap");
    assert.equal(plan.begin(0), false, "a second shutdown never begins");
    assert.equal(plan.decidedExitCode(), 75, "not even a clean-stop request");
  });

  it("keeps the force-exit deadline able to fire on its own (no unref)", () => {
    // An unref'd deadline only runs while something *else* keeps the loop alive: if a teardown step
    // parks and the loop drains, Node exits 0 — indistinguishable from a clean stop (#113 review).
    const timer = scheduleForceExit(75, 60_000);
    try {
      assert.equal(
        timer.hasRef(),
        true,
        "a ref'd timer is the only thing that survives a drained loop",
      );
    } finally {
      clearTimeout(timer);
    }
  });

  it("cannot change the exit code once shutdown has begun, so a swap still happens (#88)", () => {
    const plan = createExitPlan();
    plan.begin(75);
    const calls: { shutdown: number[]; logged: string[] } = { shutdown: [], logged: [] };
    const fatal = createFatalHandler({
      isShuttingDown: () => plan.isShuttingDown(),
      decidedExitCode: () => plan.decidedExitCode(),
      shutdown: (code) => {
        calls.shutdown.push(code);
      },
      log: (message) => calls.logged.push(message),
    });
    fatal(new Error("socket closed mid-teardown"), "unhandledRejection");
    assert.deepEqual(calls.shutdown, [], "shutdown is already running");
    assert.equal(plan.decidedExitCode(), 75, "the decided code is unchanged");
    assert.match(calls.logged[0] ?? "", /exit code 75 preserved/);
  });
});
