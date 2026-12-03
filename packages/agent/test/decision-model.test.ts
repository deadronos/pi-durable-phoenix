import assert from "node:assert/strict";
import { test } from "node:test";
import { createDecisionModel, type DecisionRequest } from "@pi-phoenix/core";
import { createDecisionService, createOpenAiDecisionProvider } from "../src/decision-model.ts";

const request: DecisionRequest<"run" | "skip"> = {
  task: "cron.gate",
  choices: ["run", "skip"],
  fallback: "run",
  context: { task: "token ghp_123456789012345678901234567890123456" },
};

test("decision wrapper redacts context and validates an out-of-enum reply", async () => {
  let payload = "";
  const model = createDecisionModel({
    id: "fake",
    classify: async ({ context }) => {
      payload = JSON.stringify(context);
      return { choice: "approve" };
    },
    probe: async () => true,
  });
  assert.equal((await model.decide(request)).source, "fallback");
  assert.doesNotMatch(payload, /ghp_123/);
});

test("non-cooperative providers cannot hold a decision past its deadline", async () => {
  const model = createDecisionModel(
    {
      id: "fake",
      classify: async () => new Promise(() => undefined),
      probe: async () => new Promise(() => undefined),
    },
    8,
  );
  assert.deepEqual(await model.decide(request).then(({ choice, source }) => ({ choice, source })), {
    choice: "run",
    source: "fallback",
  });
  assert.equal((await model.health()).ok, false);
});

test("OpenAI-compatible provider probes the configured model and uses enum structured output", async () => {
  const requests: { path: string; body: string }[] = [];
  const provider = createOpenAiDecisionProvider(
    "local-kev",
    {
      baseUrl: "http://localhost:11434/v1",
      model: "kev",
    },
    async (url, init) => {
      requests.push({ path: String(url), body: String(init?.body ?? "") });
      return new Response(
        JSON.stringify(
          String(url).endsWith("/models")
            ? { data: [{ id: "kev" }] }
            : { choices: [{ message: { content: '{"choice":"skip"}' } }] },
        ),
      );
    },
  );
  const model = createDecisionModel(provider);
  assert.equal((await model.health()).ok, true);
  assert.equal((await model.decide(request)).choice, "skip");
  assert.equal(requests[0]?.path, "http://localhost:11434/v1/models");
  const schema = JSON.parse(requests[1]?.body ?? "").response_format.json_schema.schema;
  assert.deepEqual(schema.properties.choice.enum, ["run", "skip"]);
});

test("the heartbeat loads a workspace provider and runs normally when that provider is unavailable", async () => {
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { setImmediate } = await import("node:timers/promises");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const { fauxProvider, fauxAssistantMessage } =
    await import("@earendil-works/pi-ai/providers/faux");
  const { createPhoenixRuntime } = await import("../src/runtime.ts");
  const { HeartbeatDecisionDoc } = await import("../src/cron.ts");
  const root = mkdtempSync(join(tmpdir(), "phoenix-decision-"));
  const config = {
    dataDir: join(root, "data"),
    liveDir: join(root, "blue"),
    stagingDir: join(root, "green"),
    workspaceDir: join(root, "workspace"),
    slot: "blue" as const,
    generation: 1,
    heartbeatIntervalMs: 500,
    headless: true,
    provider: "faux",
    modelId: "faux-1",
    telegramBotToken: "",
    allowedTelegramUserId: 1,
  };
  const pluginDir = join(config.workspaceDir, "plugins");
  const pluginPath = join(pluginDir, "probe.mjs");
  mkdirSync(pluginDir, { recursive: true });
  for (const dir of [config.liveDir, config.stagingDir]) mkdirSync(dir);
  const writePlugin = (valid: boolean) =>
    writeFileSync(
      pluginPath,
      `
    export default {
      name: "test-decision",
      decisionProvider: {
        id: "test",
        probe: async () => ${String(valid)},
        classify: async () => ({ choice: ${JSON.stringify(valid ? "skip" : "invalid")} }),
      },
    };
  `,
    );
  writePlugin(true);
  let now = Date.parse("2026-03-15T12:00Z");
  const open = async () => {
    const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
    faux.setResponses([fauxAssistantMessage("HEARTBEAT_OK")]);
    const models = createModels();
    models.setProvider(faux.provider);
    const runtime = await createPhoenixRuntime({
      config,
      models,
      now: () => now,
      onSwapRequested: () => undefined,
    });
    return { runtime, faux };
  };
  let instance: Awaited<ReturnType<typeof open>> | undefined;
  const waitFor = async (check: () => Promise<boolean>) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (await check()) return;
      await setImmediate();
    }
    assert.fail("Heartbeat did not reach expected state");
  };
  const heartbeat = async () =>
    (await instance?.runtime.cronManager.listJobs(BACKGROUND_CONTEXT))?.find(
      ({ id }) => id === "heartbeat",
    );
  const reopen = async () => {
    await instance?.runtime.close();
    instance = undefined;
    now += 60_000;
    instance = await open();
  };
  try {
    instance = await open();
    writeFileSync(
      join(config.workspaceDir, "personas", "main", "HEARTBEAT.md"),
      "# Heartbeat\n- Review whether the maintenance window needs a check.\n",
    );
    const updated = instance.runtime.configStore.update((prev) => ({
      ...prev,
      heartbeat: { enabled: true, intervalMs: 60_000, deliverToTelegram: false },
      decisionModel: {
        enabled: true,
        provider: "test",
        // The plugin loader's provider takes precedence over a same-id endpoint configuration.
        providers: { test: { baseUrl: "http://127.0.0.1:1", model: "unused" } },
        hooks: { cronGate: true },
      },
    }));
    assert.equal(updated.ok, true);
    await instance.runtime.cronManager.syncHeartbeatJob(
      instance.runtime.configStore.get().heartbeat,
      BACKGROUND_CONTEXT,
    );
    await waitFor(async () => instance?.runtime.harness.wake().at === now + 60_000);
    await reopen();
    await waitFor(
      async () => (await heartbeat())?.lastSummary?.includes("decision model") === true,
    );
    assert.equal(instance?.faux.state.callCount, 0);
    assert.match(
      (await instance?.runtime.decisionModelStatus()) ?? "",
      /ready.*1 model.*0 fallback/,
    );
    await waitFor(async () => instance?.runtime.harness.wake().at === now + 60_000);
    const taskId = (await heartbeat())?.taskId;
    assert.ok(taskId != null);
    // Persist the checkpoint that a worker would leave if it died just after choosing.
    await instance!.runtime.harness.commit(async (tx) => {
      const decision = await tx.doc(HeartbeatDecisionDoc, taskId);
      decision.runAt = now + 60_000;
      decision.choice = "skip";
    }, BACKGROUND_CONTEXT);
    writePlugin(false);
    await reopen();
    await waitFor(async () => (await heartbeat())?.lastRunAt === now);
    assert.equal(instance?.faux.state.callCount, 0);
    assert.match(
      (await instance?.runtime.decisionModelStatus()) ?? "",
      /unavailable.*0 model.*0 fallback/,
    );
    await waitFor(async () => instance?.runtime.harness.wake().at === now + 60_000);
    await reopen();
    await waitFor(async () => (await heartbeat())?.lastRunAt === now);
    assert.equal(instance?.faux.state.callCount, 1);
    assert.match(
      (await instance?.runtime.decisionModelStatus()) ?? "",
      /unavailable.*0 model.*1 fallback/,
    );
  } finally {
    await instance?.runtime.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("decision service selects the native kev adapter for provider id kev", async () => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const paths: string[] = [];
  const server = createServer((incoming, response) => {
    paths.push(incoming.url ?? "");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ answers: { decision: { choice: "skip", confidence: 0.93 } } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  try {
    const service = createDecisionService(
      () => ({
        enabled: true,
        provider: "kev",
        timeoutMs: 1_500,
        providers: {
          kev: { baseUrl: `http://127.0.0.1:${String(address.port)}`, model: "kev-latest" },
        },
      }),
      () => undefined,
    );
    const result = await service.decide({
      task: "cron.gate",
      choices: ["run", "skip"],
      fallback: "run",
      context: { checklist: "- check the maintenance window" },
    });
    assert.equal(result.source, "model");
    assert.equal(result.choice, "skip");
    assert.deepEqual(paths, ["/v1/systemone"], "kev must not be spoken to as OpenAI");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("decision service applies the configured confidence threshold", async () => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ answers: { decision: { choice: "skip", confidence: 0.3 } } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  try {
    const baseUrl = `http://127.0.0.1:${String(address.port)}`;
    const service = createDecisionService(
      () => ({
        enabled: true,
        provider: "kev",
        confidenceThreshold: 0.6,
        providers: { kev: { baseUrl, model: "kev-latest" } },
      }),
      () => undefined,
    );
    const result = await service.decide({
      task: "cron.gate",
      choices: ["run", "skip"],
      fallback: "run",
      context: {},
    });
    assert.equal(result.source, "fallback");
    assert.equal(result.choice, "run", "0.3 < 0.6 must run the heartbeat");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
