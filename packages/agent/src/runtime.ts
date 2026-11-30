import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import {
  AssistantEntry,
  type Conversation,
  Harness,
  type Storage,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { AgentConfig } from "./config.ts";
import {
  getIpcPaths,
  type HeartbeatPayload,
  readJsonIfExists,
  removeFileIfExists,
  type RestartFlagPayload,
  type RollbackNotice,
  type SwapSuccessNotice,
  writeJsonAtomic,
} from "./ipc.ts";
import { buildPhoenixRegistry } from "./tools/index.ts";

export interface PhoenixRuntimeOptions {
  config: AgentConfig;
  storage?: Storage;
  models?: Models;
  onSwapRequested: (flag: RestartFlagPayload) => void;
}

export interface PromptOptions {
  requestId?: string;
  whenBusy?: "followUp" | "steer" | "reject";
}

export interface PhoenixRuntime {
  readonly harness: Harness;
  readonly root: Conversation;
  readonly config: AgentConfig;
  prompt(content: string, options?: PromptOptions): Promise<string>;
  abort(): Promise<void>;
  reset(handoff?: string): Promise<void>;
  compact(instructions?: string): Promise<string>;
  startHeartbeat(): void;
  stopHeartbeat(): void;
  handlePostBootNotices(notify: (message: string) => Promise<void>): Promise<void>;
  close(): Promise<void>;
}

function extractTextFromEntry(entry: { model?: readonly unknown[] } | undefined): string {
  const message = entry?.model?.[0] as
    | { content?: readonly { type?: string; text?: string }[] }
    | undefined;
  if (!message || !Array.isArray(message.content)) {
    return "";
  }
  return message.content
    .filter(
      (block): block is { type: "text"; text: string } =>
        block?.type === "text" && typeof block.text === "string",
    )
    .map((block) => block.text)
    .join("\n")
    .trim();
}

export async function createPhoenixRuntime(
  options: PhoenixRuntimeOptions,
): Promise<PhoenixRuntime> {
  const { config } = options;
  const ipc = getIpcPaths(config.dataDir);
  mkdirSync(config.dataDir, { recursive: true });

  const storage = options.storage ?? (await openNodeSqliteStorage(ipc.sqlitePath));
  const models = options.models ?? builtinModels();
  const registry = buildPhoenixRegistry({
    slot: config.slot,
    generation: config.generation,
    liveDir: config.liveDir,
    stagingDir: config.stagingDir,
    workspaceDir: config.workspaceDir,
    dataDir: config.dataDir,
    onSwapRequested: options.onSwapRequested,
  });

  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? config.stagingDir }),
      onReport: (report) => {
        console.error("[pi-phoenix] harness report:", report.kind, report.error);
      },
    },
    BACKGROUND_CONTEXT,
  );

  const root = await harness.root(BACKGROUND_CONTEXT, {
    agent: {
      model: { provider: config.provider, modelId: config.modelId },
      cwd: config.stagingDir,
    },
  });

  // Ensure cwd tracks the active staging slot after a blue/green swap.
  await root.configure(
    {
      model: { provider: config.provider, modelId: config.modelId },
      cwd: config.stagingDir,
    },
    BACKGROUND_CONTEXT,
  );

  harness.resume();

  let heartbeatTimer: NodeJS.Timeout | undefined;

  const writeHeartbeat = () => {
    const payload: HeartbeatPayload = {
      pid: process.pid,
      slot: config.slot,
      generation: config.generation,
      ts: Date.now(),
      status: "ready",
    };
    writeJsonAtomic(ipc.heartbeatPath, payload);
  };

  const prompt = async (content: string, promptOptions?: PromptOptions): Promise<string> => {
    const submission = await root.submit(
      {
        type: "input",
        content,
        requestId: promptOptions?.requestId,
        whenBusy: promptOptions?.whenBusy ?? "followUp",
      },
      BACKGROUND_CONTEXT,
    );
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    if (settled.status === "done" && settled.type === "input") {
      if (settled.answer === undefined) {
        return "(Completed with no text response.)";
      }
      const answer = await root.commit(
        (tx) => tx.entry(AssistantEntry, settled.answer!),
        BACKGROUND_CONTEXT,
      );
      return extractTextFromEntry(answer) || "(Completed with no text response.)";
    }
    const reason = "reason" in settled ? settled.reason : "unknown";
    const detail = "detail" in settled && settled.detail ? `: ${settled.detail}` : "";
    return `Run ended without an answer (${reason}${detail}).`;
  };

  const stopHeartbeat = () => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  return {
    harness,
    root,
    config,
    prompt,

    async abort() {
      await root.abort(BACKGROUND_CONTEXT);
    },

    async reset(handoff?: string) {
      await root.reset(handoff, BACKGROUND_CONTEXT);
    },

    async compact(instructions?: string) {
      const taskId = await root.compact(instructions, BACKGROUND_CONTEXT);
      const settled = await harness.waitForTask(taskId, BACKGROUND_CONTEXT);
      if (settled.state.outcome.status === "completed") {
        return "Compaction completed.";
      }
      return `Compaction ended with status: ${settled.state.outcome.status}.`;
    },

    startHeartbeat() {
      writeHeartbeat();
      stopHeartbeat();
      heartbeatTimer = setInterval(writeHeartbeat, config.heartbeatIntervalMs);
      heartbeatTimer.unref();
    },

    stopHeartbeat,

    async handlePostBootNotices(notify) {
      const rollback = readJsonIfExists<RollbackNotice>(ipc.rollbackNoticePath);
      if (rollback !== undefined) {
        removeFileIfExists(ipc.rollbackNoticePath);
        const crashTail = existsSync(rollback.crashLogPath)
          ? readFileSync(rollback.crashLogPath, "utf8").slice(-3_000)
          : "(no crash log captured)";

        await notify(
          [
            `⚠️ Rollback triggered: slot "${rollback.failedSlot}" (gen ${rollback.failedGeneration}) failed to boot.`,
            `Restored slot: "${rollback.restoredSlot}".`,
            `Reason: ${rollback.reason}`,
            "",
            "Feeding crash diagnostics back to the agent...",
          ].join("\n"),
        );

        const diagnosis = await prompt(
          [
            `[SYSTEM ROLLBACK NOTICE]`,
            `Your previous swap to slot "${rollback.failedSlot}" (generation ${rollback.failedGeneration}) failed and the Watchdog rolled back to "${rollback.restoredSlot}".`,
            `Reason: ${rollback.reason}`,
            "",
            "Captured crash log:",
            "```",
            crashTail,
            "```",
            "",
            "Summarize what went wrong concisely and tell the user whether you can fix it in the staging slot.",
          ].join("\n"),
          { requestId: `rollback:${rollback.rolledBackAt}` },
        );
        await notify(diagnosis);
        return;
      }

      const swapSuccess = readJsonIfExists<SwapSuccessNotice>(ipc.swapSuccessNoticePath);
      if (swapSuccess !== undefined) {
        removeFileIfExists(ipc.swapSuccessNoticePath);
        await notify(
          `✅ Phoenix switched cleanly to slot "${swapSuccess.slot}" (gen ${swapSuccess.generation}): ${swapSuccess.reason}`,
        );
      }
    },

    async close() {
      stopHeartbeat();
      await harness.close(BACKGROUND_CONTEXT);
    },
  };
}
