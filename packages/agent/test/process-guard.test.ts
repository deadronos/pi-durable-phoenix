import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFatalHandler, guardedStep, runDetached } from "../src/process-guard.ts";

const quiet = { log: () => undefined };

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

  it("starts a shutdown with code 1 for a fatal error before shutdown began", () => {
    const calls: { shutdown: number[]; exit: number[] } = { shutdown: [], exit: [] };
    const fatal = createFatalHandler({
      isShuttingDown: () => false,
      shutdownExitCode: () => 0,
      shutdown: (code) => {
        calls.shutdown.push(code);
      },
      exit: (code) => {
        calls.exit.push(code);
      },
      log: quiet.log,
    });
    fatal(new Error("boom"), "uncaughtException");
    assert.deepEqual(calls.shutdown, [1]);
    assert.deepEqual(calls.exit, [], "the shutdown path decides the exit, not the handler");
  });

  it("cannot change the exit code once shutdown has begun, so a swap still happens (#88)", () => {
    const calls: { shutdown: number[]; exit: number[]; logged: string[] } = {
      shutdown: [],
      exit: [],
      logged: [],
    };
    const fatal = createFatalHandler({
      isShuttingDown: () => true,
      shutdownExitCode: () => 75, // SWAP_EXIT_CODE
      shutdown: (code) => {
        calls.shutdown.push(code);
      },
      exit: (code) => {
        calls.exit.push(code);
      },
      log: (message) => calls.logged.push(message),
    });
    fatal(new Error("socket closed mid-teardown"), "unhandledRejection");
    assert.deepEqual(calls.shutdown, [], "shutdown is already running");
    assert.deepEqual(calls.exit, [], "an immediate exit would truncate the in-flight teardown");
    assert.match(calls.logged[0] ?? "", /exit code 75 preserved/);
  });
});
