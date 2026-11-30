import { createTelegramBridge, type TelegramBridge } from "@pi-phoenix/channel-telegram";
import { loadAgentConfig, SWAP_EXIT_CODE } from "@pi-phoenix/core";
import { createPhoenixRuntime } from "./runtime.ts";

async function main(): Promise<void> {
  const config = loadAgentConfig();
  let shuttingDown = false;
  let telegram: TelegramBridge | undefined;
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
      if (telegram !== undefined) {
        await telegram.stop();
      }
      if (runtime !== undefined) {
        await runtime.close();
      }
    } finally {
      clearTimeout(forceExitTimer);
      process.exit(exitCode);
    }
  };

  runtime = await createPhoenixRuntime({
    config,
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

  process.on("SIGINT", () => {
    void shutdown(0);
  });
  process.on("SIGTERM", () => {
    void shutdown(0);
  });

  if (!config.headless) {
    telegram = createTelegramBridge(config, runtime);
    await telegram.start();
    runtime.setProactiveHandler((message) => telegram!.sendOwnerMessage(message));
    runtime.setApprovalHandler((request) => telegram!.sendApprovalPrompt(request));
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

  await runtime.handlePostBootNotices(async (message) => {
    if (telegram !== undefined) {
      await telegram.sendOwnerMessage(message);
    } else {
      console.log(`[pi-phoenix] Post-boot notice:\n${message}`);
    }
  });
}

main().catch((error) => {
  console.error("[pi-phoenix] Fatal boot error:", error);
  process.exit(1);
});
