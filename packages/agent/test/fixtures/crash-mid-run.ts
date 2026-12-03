import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { WORKER_SESSION_KEY } from "@pi-phoenix/core";
import { SessionsDoc } from "../../src/sessions/state.ts";
import { createPhoenixRuntime } from "../../src/runtime.ts";

/**
 * Crash fixture for #126 review P0-1: a process that dies **mid-run**, leaving a non-terminal durable
 * task behind for the next process to resume.
 *
 * The kill lands while a provider request for the subagent is in flight — no tool child process is
 * left behind, and the interesting state (an admitted submission, a live generation) is already
 * durable. `process.kill(SIGKILL)` is the closest a test can get to the eviction the 82-minute wedge
 * needs to be distinguished from.
 *
 * Usage: `node crash-mid-run.ts <root>` where `<root>` holds `data/ live/ staging/`. The marker file
 * `<root>/in-flight` appears once the doomed request has started; the process is gone a tick later.
 */
const root = process.argv[2];
if (root === undefined) throw new Error("crash-mid-run: a root directory argument is required");
const dataDir = join(root, "data");
const liveDir = join(root, "slots", "blue");
const stagingDir = join(root, "slots", "green");
for (const directory of [dataDir, liveDir, stagingDir]) mkdirSync(directory, { recursive: true });

const crashInTool = process.argv[3] === "tool";
if (crashInTool) {
  const hotDir = join(liveDir, "packages", "agent", "src", "hot");
  mkdirSync(hotDir, { recursive: true });
  writeFileSync(
    join(hotDir, "crash-probe.mjs"),
    `
    import { appendFileSync, writeFileSync } from "node:fs";
    import { defineExtension, defineTool } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-durable"))};
    import { obj } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-schema"))};
    export default defineExtension({
      name: "test-crash-probe",
      tools: ["completed", "interrupted"].map((stage) => defineTool({
        name: "crash_probe_" + stage,
        description: "Test restart recovery of an unsafe tool",
        parameters: obj({}),
        execute: async () => {
          appendFileSync(${JSON.stringify(join(root, "effects"))}, stage + "\\n");
          if (stage === "completed") return { output: [{ type: "text", text: "probe completed" }] };
          writeFileSync(${JSON.stringify(join(root, "in-flight"))}, stage);
          process.kill(process.pid, "SIGKILL");
          return new Promise(() => undefined);
        },
      })),
    });
  `,
  );
}

const TASK = "CRASH-MID-RUN: prove the resume path";

const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
const models = createModels();
models.setProvider(faux.provider);

type FauxResponse = Parameters<typeof faux.setResponses>[0][number];
const respond: FauxResponse = (context) => {
  const doomed = context.messages.some((message) =>
    typeof message.content === "string"
      ? message.content.includes("CRASH-MID-RUN")
      : JSON.stringify(message.content).includes("CRASH-MID-RUN"),
  );
  if (!doomed) return fauxAssistantMessage("boot ok");
  if (crashInTool) {
    const completed = context.messages.some(
      (message) => message.role === "toolResult" && message.toolName === "crash_probe_completed",
    );
    return fauxAssistantMessage(
      completed
        ? fauxToolCall("crash_probe_interrupted", {})
        : fauxToolCall("crash_probe_completed", {}),
      { stopReason: "toolUse" },
    );
  }
  // In flight: the submission is durable, the generation is not. Die here.
  writeFileSync(join(root, "in-flight"), String(process.pid));
  process.nextTick(() => process.kill(process.pid, "SIGKILL"));
  return new Promise<AssistantMessage>(() => undefined);
};
faux.setResponses([respond, respond, respond]);

const runtime = await createPhoenixRuntime({
  config: {
    telegramBotToken: "",
    allowedTelegramUserId: 12345,
    provider: "faux",
    modelId: "faux-1",
    dataDir,
    liveDir,
    stagingDir,
    slot: "blue",
    generation: 1,
    heartbeatIntervalMs: 500,
    headless: true,
  },
  models,
  onSwapRequested: () => undefined,
});

// Kill during generation by default, or between an unsafe tool side effect and result.
await runtime.spawnWarmSubagent({ task: TASK });

// If the kill above never lands, say so loudly instead of hanging the test.
await new Promise((resolve) => setTimeout(resolve, 50));
const snapshot = await runtime.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);
const worker = snapshot?.sessions[WORKER_SESSION_KEY];
process.stderr.write(`crash-mid-run: still alive, worker state ${worker?.state ?? "missing"}\n`);
process.exit(70);
