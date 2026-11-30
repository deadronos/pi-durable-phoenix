import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type AgentConfig, PhoenixConfigStore } from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";

function makeTempConfig(rootDir: string): AgentConfig {
  const dataDir = join(rootDir, "data");
  const liveDir = join(rootDir, "slots", "blue");
  const stagingDir = join(rootDir, "slots", "green");
  const workspaceDir = join(rootDir, "workspace");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(liveDir, { recursive: true });
  mkdirSync(stagingDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  return {
    telegramBotToken: "",
    allowedTelegramUserId: 11111,
    provider: "faux",
    modelId: "faux-1",
    dataDir,
    liveDir,
    stagingDir,
    workspaceDir,
    slot: "blue",
    generation: 1,
    heartbeatIntervalMs: 500,
    headless: true,
  };
}

describe("M3: Hot-Loadable Plugins, MCP Bridge & Code Mode", () => {
  it("hot-loads, reloads, and disables Pi Durable plugins without restarting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-m3-plugins-"));
    let runtime: Awaited<ReturnType<typeof createPhoenixRuntime>> | undefined;
    try {
      const cfg = makeTempConfig(dir);
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      const seenToolOutputs: string[] = [];
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("greet_user", { name: "Alice" }), {
          stopReason: "toolUse",
        }),
        (ctx) => {
          const last = ctx.messages[ctx.messages.length - 1] as { content?: { text?: string }[] };
          seenToolOutputs.push(last?.content?.[0]?.text ?? "");
          return fauxAssistantMessage("Greeted v1");
        },
        fauxAssistantMessage(fauxToolCall("greet_user", { name: "Bob" }), {
          stopReason: "toolUse",
        }),
        (ctx) => {
          const last = ctx.messages[ctx.messages.length - 1] as { content?: { text?: string }[] };
          seenToolOutputs.push(last?.content?.[0]?.text ?? "");
          return fauxAssistantMessage("Greeted v2");
        },
      ]);

      runtime = await createPhoenixRuntime({
        config: cfg,
        models,
        onSwapRequested: () => undefined,
      });

      const pluginFile = join(cfg.workspaceDir!, "plugins", "greeter.mjs");
      writeFileSync(
        pluginFile,
        `export default {
          name: "plugin-greeter",
          tools: [{
            name: "greet_user",
            description: "Greet a user",
            parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
            async execute(args) {
              return { output: [{ type: "text", text: "Hello v1, " + args.name }] };
            }
          }]
        };\n`,
        "utf8",
      );

      const loaded1 = await runtime.reloadPlugins();
      assert.deepEqual(loaded1.loaded, ["greeter"]);
      assert.deepEqual(loaded1.errors, []);

      assert.equal(await runtime.prompt("Greet Alice", { requestId: "p1" }), "Greeted v1");
      assert.equal(seenToolOutputs[0], "Hello v1, Alice");

      // Hot-reload plugin v2 in place without restarting runtime
      writeFileSync(
        pluginFile,
        `export default {
          name: "plugin-greeter",
          tools: [{
            name: "greet_user",
            description: "Greet a user v2",
            parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
            async execute(args) {
              return { output: [{ type: "text", text: "Hello v2, " + args.name }] };
            }
          }]
        };\n`,
        "utf8",
      );

      const loaded2 = await runtime.reloadPlugins();
      assert.deepEqual(loaded2.loaded, ["greeter"]);

      assert.equal(await runtime.prompt("Greet Bob", { requestId: "p2" }), "Greeted v2");
      assert.equal(seenToolOutputs[1], "Hello v2, Bob");

      // Disable plugin via phoenix.config.json and reload
      runtime.configStore.update((prev) => ({
        ...prev,
        plugins: { ...prev.plugins, disabled: ["greeter"] },
      }));
      const loaded3 = await runtime.reloadPlugins();
      assert.deepEqual(loaded3.loaded, []);
    } finally {
      await runtime?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("connects a stdio MCP server, registers namespaced tools, and executes tool calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-m3-mcp-"));
    let runtime: Awaited<ReturnType<typeof createPhoenixRuntime>> | undefined;
    try {
      const cfg = makeTempConfig(dir);
      const mockServerPath = join(dir, "mock-mcp-server.mjs");
      writeFileSync(
        mockServerPath,
        `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-math", version: "1.0.0" } }
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [{
          name: "add",
          description: "Add two integers",
          inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] }
        }]
      }
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    const sum = Number(msg.params.arguments.a) + Number(msg.params.arguments.b);
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: String(sum) }] }
    }) + "\\n");
  }
});
`,
        "utf8",
      );

      // Pre-configure MCP server in phoenix.config.json
      const store = new PhoenixConfigStore(cfg);
      store.update((prev) => ({
        ...prev,
        mcp: {
          servers: {
            math: {
              enabled: true,
              command: process.execPath,
              args: [mockServerPath],
              description: "Mock math MCP server",
              deferred: false,
            },
          },
        },
      }));

      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      const seenOutputs: string[] = [];
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("mcp__math__add", { a: 17, b: 25 }), {
          stopReason: "toolUse",
        }),
        (ctx) => {
          const last = ctx.messages[ctx.messages.length - 1] as { content?: { text?: string }[] };
          seenOutputs.push(last?.content?.[0]?.text ?? "");
          return fauxAssistantMessage("The sum is 42.");
        },
      ]);

      runtime = await createPhoenixRuntime({
        config: cfg,
        models,
        onSwapRequested: () => undefined,
      });

      const status = runtime.mcpStatus();
      assert.equal(status.length, 1);
      assert.equal(status[0]?.name, "math");
      assert.equal(status[0]?.connected, true);
      assert.equal(status[0]?.tools, 1);

      const reply = await runtime.prompt("Add 17 and 25", { requestId: "mcp-1" });
      assert.equal(reply, "The sum is 42.");
      assert.equal(seenOutputs[0], "42");
    } finally {
      await runtime?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enables Code Mode sandbox when configured and executes nested tool calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-m3-codemode-"));
    let runtime: Awaited<ReturnType<typeof createPhoenixRuntime>> | undefined;
    try {
      const cfg = makeTempConfig(dir);
      const store = new PhoenixConfigStore(cfg);
      store.update((prev) => ({
        ...prev,
        codemode: { enabled: true, memoryLimitMb: 128 },
      }));

      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      const seenOutputs: string[] = [];
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("codemode", {
            code: `const t = await tools.current_time({}); return "TIME_OK:" + t;`,
          }),
          { stopReason: "toolUse" },
        ),
        (ctx) => {
          const last = ctx.messages[ctx.messages.length - 1] as { content?: { text?: string }[] };
          const combined = (last?.content ?? []).map((block) => block.text ?? "").join("\n");
          seenOutputs.push(combined);
          return fauxAssistantMessage("Code mode ran successfully.");
        },
      ]);

      runtime = await createPhoenixRuntime({
        config: cfg,
        models,
        onSwapRequested: () => undefined,
      });

      const reply = await runtime.prompt("Run code mode script", { requestId: "cm-1" });
      assert.equal(reply, "Code mode ran successfully.");
      assert.match(seenOutputs[0] ?? "", /TIME_OK:/);
    } finally {
      await runtime?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
