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
import { createPhoenixRuntime } from "./runtime.ts";

// A swap is requested by exiting with SWAP_EXIT_CODE; anything that can change that exit code can
// therefore silently cancel a deploy (#88). Module scope so the fatal-error handler can honour it:
// once shutdown has begun, later failures are reported but cannot decide how the process exits.
let shuttingDown = false;
let shutdownExitCode = 0;

/**
 * Run one teardown step, swallowing its failure: a harness that is already sealed (the race that
 * turned a requested swap into a crash, #88) must not be able to change the exit code.
 */
async function guardedStep(
  label: string,
  step: (() => Promise<void> | void) | undefined,
): Promise<void> {
  if (step === undefined) return;
  try {
    await step();
  } catch (err) {
    console.error(`[pi-phoenix] ${label} failed during shutdown (ignored):`, err);
  }
}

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

  await runtime.handlePostBootNotices();
}

main().catch((error) => {
  if (shuttingDown) {
    // The shutdown path already decided the exit code — a swap must still happen (#88).
    console.error("[pi-phoenix] Error after shutdown began (exit code preserved):", error);
    process.exit(shutdownExitCode);
  }
  console.error("[pi-phoenix] Fatal boot error:", error);
  process.exit(1);
});
