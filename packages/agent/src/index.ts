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

async function main(): Promise<void> {
  const config = loadAgentConfig();
  mkdirSync(config.dataDir, { recursive: true });
  const delivery = config.headless
    ? undefined
    : new TelegramDeliveryQueue(join(config.dataDir, "telegram.sqlite"));
  let shuttingDown = false;
  let telegram: TelegramBridge | undefined;
  let controlUi: ControlUiAdapter | undefined;
  let runtime: Awaited<ReturnType<typeof createPhoenixRuntime>> | undefined;

  const shutdown = async (exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[pi-phoenix] Shutting down (exitCode=${exitCode})...`);
    // Stop heartbeating immediately so Watchdog never mistakes a shutting-down process for healthy.
    runtime?.stopHeartbeat();
    // Hard deadline so an in-flight Telegram handler cannot wedge shutdown indefinitely.
    const forceExitTimer = setTimeout(() => {
      console.warn(`[pi-phoenix] Graceful shutdown timed out; forcing exit(${exitCode}).`);
      process.exit(exitCode);
    }, 4_000);
    forceExitTimer.unref();
    try {
      try {
        await telegram?.stop();
      } finally {
        try {
          await controlUi?.stop();
        } finally {
          await runtime?.close();
          delivery?.close();
        }
      }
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

  // Only start heartbeating once storage, harness, and Telegram init succeeded!
  runtime.startHeartbeat();
  console.log(
    `[pi-phoenix] Ready on slot="${config.slot}" generation=${config.generation} pid=${process.pid}`,
  );

  await runtime.handlePostBootNotices();
}

main().catch((error) => {
  console.error("[pi-phoenix] Fatal boot error:", error);
  process.exit(1);
});
