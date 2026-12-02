import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  createTelegramBridge,
  enqueueControlUiTelegramMirror,
  enqueueTelegramMessage,
  type TelegramBridge,
  TelegramDeliveryQueue,
} from "@pi-phoenix/channel-telegram";
import { loadAgentConfig, MAIN_SESSION_KEY, redactText, SWAP_EXIT_CODE } from "@pi-phoenix/core";

import { createControlUiAdapter, type ControlUiAdapter } from "./control-ui-adapter.ts";
import { createFatalHandler, guardedStep, runDetached } from "./process-guard.ts";
import { createPhoenixRuntime } from "./runtime.ts";

// A swap is requested by exiting with SWAP_EXIT_CODE; anything that can change that exit code can
// therefore silently cancel a deploy (#88). Module scope so the fatal-error handler can honour it:
// once shutdown has begun, later failures are reported but cannot decide how the process exits.
let shuttingDown = false;
let shutdownExitCode = 0;
/** Set once `main()` has built its shutdown closure; the fatal handler uses it for an orderly exit. */
let requestShutdown: ((exitCode: number) => void) | undefined;

async function main(): Promise<void> {
  const config = loadAgentConfig();
  mkdirSync(config.dataDir, { recursive: true });
  const delivery = config.headless
    ? undefined
    : new TelegramDeliveryQueue(join(config.dataDir, "telegram.sqlite"));
  let telegram: TelegramBridge | undefined;
  let controlUi: ControlUiAdapter | undefined;
  let runtime: Awaited<ReturnType<typeof createPhoenixRuntime>> | undefined;

  const shutdown = async (exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    shutdownExitCode = exitCode;
    console.log(`[pi-phoenix] Shutting down (exitCode=${exitCode})...`);
    // Stop heartbeating immediately so Watchdog never mistakes a shutting-down process for healthy.
    try {
      runtime?.stopHeartbeat();
    } catch (err) {
      console.error("[pi-phoenix] stopHeartbeat failed during shutdown:", err);
    }
    // Hard deadline so an in-flight Telegram handler cannot wedge shutdown indefinitely.
    const forceExitTimer = setTimeout(() => {
      console.warn(`[pi-phoenix] Graceful shutdown timed out; forcing exit(${exitCode}).`);
      process.exit(exitCode);
    }, 4_000);
    forceExitTimer.unref();
    try {
      await guardedStep(
        "telegram.stop",
        telegram === undefined ? undefined : () => telegram!.stop(),
      );
      await guardedStep(
        "controlUi.stop",
        controlUi === undefined ? undefined : () => controlUi!.stop(),
      );
      await guardedStep(
        "runtime.close",
        runtime === undefined ? undefined : () => runtime!.close(),
      );
      await guardedStep(
        "delivery.close",
        delivery === undefined ? undefined : () => delivery!.close(),
      );
    } finally {
      clearTimeout(forceExitTimer);
      process.exit(exitCode);
    }
  };
  requestShutdown = (exitCode) => {
    void shutdown(exitCode);
  };

  runtime = await createPhoenixRuntime({
    config,
    onProactiveMessage:
      delivery === undefined
        ? undefined
        : async (text, id) =>
            enqueueTelegramMessage(delivery, id, config.allowedTelegramUserId, text),
    onControlUiSettled:
      delivery === undefined
        ? undefined
        : async (record, answer) => {
            if (record.sessionKey !== MAIN_SESSION_KEY || record.source !== "browser") return;
            enqueueControlUiTelegramMirror(
              delivery,
              record.requestId,
              config.allowedTelegramUserId,
              "input",
              record.text,
            );
            if (answer.length > 0) {
              enqueueControlUiTelegramMirror(
                delivery,
                record.requestId,
                config.allowedTelegramUserId,
                "output",
                answer,
              );
            }
          },
    onStorageFailed: () => {
      void shutdown(1);
    },
    onSwapRequested: (flag) => {
      console.log(
        `[pi-phoenix] Swap requested to slot "${flag.targetSlot}" (${flag.reason}). Scheduling clean exit.`,
      );
      // Allow Pi Durable to commit the tool result before closing.
      setTimeout(() => {
        void shutdown(SWAP_EXIT_CODE);
      }, 350);
    },
  });

  controlUi = createControlUiAdapter(runtime);
  try {
    await controlUi.start();
  } catch (cause) {
    await runtime.close();
    delivery?.close();
    throw new Error("Agent control UI adapter failed to start", { cause });
  }

  process.on("SIGINT", () => {
    void shutdown(0);
  });
  process.on("SIGTERM", () => {
    void shutdown(0);
  });

  if (delivery !== undefined) {
    telegram = createTelegramBridge(config, runtime, delivery, (error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[pi-phoenix] Telegram polling stopped:", redactText(message));
      void shutdown(1);
    });
    await telegram.start();
    runtime.setApprovalHandler((request) => telegram!.sendApprovalPrompt(request));
    // Config rejections happen while nobody is asking a question, so they need an unprompted path.
    runtime.setOwnerNotifier((text) => telegram!.sendOwnerMessage(text));
  } else {
    console.log(
      `[pi-phoenix] Started in headless mode (slot=${config.slot}, gen=${config.generation}).`,
    );
  }

  const compactionLine = runtime.compactionStatus?.();
  if (compactionLine !== undefined) {
    console.log(`[pi-phoenix] Compaction triggers at ${compactionLine}`);
  }

  // Only start heartbeating once storage, harness, and Telegram init succeeded!
  runtime.startHeartbeat();
  console.log(
    `[pi-phoenix] Ready on slot="${config.slot}" generation=${config.generation} pid=${process.pid}`,
  );

  // #113: notices are post-boot work, not boot work. Awaiting them here made a rejected notice (or a
  // wake-up queued for an hour) report "Fatal boot error" and exit(1) on a healthy agent.
  runDetached("post-boot notices", () => runtime!.handlePostBootNotices());
}

const fatal = createFatalHandler({
  isShuttingDown: () => shuttingDown,
  shutdownExitCode: () => shutdownExitCode,
  shutdown: (exitCode) => {
    if (requestShutdown === undefined) {
      // Nothing has booted far enough to have anything to close.
      console.error(
        `[pi-phoenix] Fatal error (exitCode=${String(exitCode)}): no shutdown path yet.`,
      );
      process.exit(exitCode);
      return;
    }
    requestShutdown(exitCode);
  },
  exit: (code) => process.exit(code),
  log: (message, error) => {
    const text = error instanceof Error ? error.message : String(error);
    console.error(message, redactText(text));
  },
});

// Without these, Node kills the process on an unhandled rejection (exit code 1) with no teardown at
// all — no heartbeat stop, no swap, and no crash log the watchdog can attribute.
process.on("unhandledRejection", (error) => fatal(error, "unhandledRejection"));
process.on("uncaughtException", (error) => fatal(error, "uncaughtException"));

main().catch((error) => {
  if (shuttingDown) {
    // The shutdown path already decided the exit code — a swap must still happen (#88).
    console.error("[pi-phoenix] Error after shutdown began (exit code preserved):", error);
    process.exit(shutdownExitCode);
  }
  console.error("[pi-phoenix] Fatal boot error:", error);
  process.exit(1);
});
