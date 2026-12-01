import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, type TestContext } from "node:test";
import { createDashboardServer } from "../src/dashboard.ts";
import { getWatchdogPaths } from "../src/state.ts";
import { type WatchdogSnapshot, WatchdogSupervisor } from "../src/watchdog.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, stepMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

function writeHealthyAgent(slotDir: string): void {
  mkdirSync(join(slotDir, "src"), { recursive: true });
  writeFileSync(
    join(slotDir, "src/index.ts"),
    `
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dataDir = process.env.PHOENIX_DATA_DIR!;
const slot = process.env.PHOENIX_SLOT!;
const generation = Number(process.env.PHOENIX_GENERATION!);

const beat = () => {
  const temp = join(dataDir, "heartbeat.tmp");
  writeFileSync(temp, JSON.stringify({ pid: process.pid, slot, generation, ts: Date.now(), status: "ready" }));
  renameSync(temp, join(dataDir, "heartbeat.json"));
};

beat();
const timer = setInterval(beat, 60);
process.on("SIGTERM", () => {
  clearInterval(timer);
  process.exit(0);
});
`,
  );
}

describe("Watchdog Dashboard HTTP & SSE API", () => {
  it("serves HTML UI, /healthz, /api/status, SSE stream, and manual swap action", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-dash-test-"));
    const paths = getWatchdogPaths(runtimeDir);
    writeHealthyAgent(paths.blueDir);
    writeHealthyAgent(paths.greenDir);

    const supervisor = new WatchdogSupervisor({
      runtimeDir,
      bootGraceMs: 1_500,
      heartbeatPollMs: 40,
      heartbeatStaleMs: 1_500,
      silent: true,
    });

    const dashboard = createDashboardServer(supervisor, { host: "127.0.0.1", port: 0 });

    try {
      supervisor.start();
      const { host, port } = await dashboard.start();
      const baseUrl = `http://${host}:${port}`;

      await waitFor(() => supervisor.getSnapshot().process.healthy);

      // 1. HTML dashboard
      const htmlRes = await fetch(`${baseUrl}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.match(html, /pi-phoenix/);
      assert.match(html, /color-scheme/);
      assert.match(html, /<dialog id="confirm-dialog"/);
      assert.match(html, /id="route-overview"/);
      assert.match(html, /id="route-runtime"/);
      assert.match(html, /id="route-settings"/);

      // 2. /healthz
      const healthRes = await fetch(`${baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), { ok: true, slot: "blue", generation: 1 });

      // 3. /api/status
      const statusRes = await fetch(`${baseUrl}/api/status`);
      assert.equal(statusRes.status, 200);
      const snapshot = (await statusRes.json()) as WatchdogSnapshot;
      assert.equal(snapshot.deployState.activeSlot, "blue");
      assert.equal(snapshot.process.healthy, true);

      // 4. SSE /api/events sends initial status event
      const abort = new AbortController();
      const sseRes = await fetch(`${baseUrl}/api/events`, { signal: abort.signal });
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
      const reader = sseRes.body?.getReader();
      assert.ok(reader !== undefined);
      const firstChunk = await reader.read();
      const text = new TextDecoder().decode(firstChunk.value);
      assert.match(text, /event: status/);
      abort.abort();

      // 5. POST /api/actions/swap switches blue -> green
      const swapRes = await fetch(`${baseUrl}/api/actions/swap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Dashboard integration test" }),
      });
      assert.equal(swapRes.status, 202);

      await waitFor(() => {
        const snap = supervisor.getSnapshot();
        return snap.deployState.activeSlot === "green" && snap.process.healthy;
      });

      // 6. Existing restart and rollback actions remain reachable from the shell.
      const restartRes = await fetch(`${baseUrl}/api/actions/restart`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(restartRes.status, 202);

      const rollbackRes = await fetch(`${baseUrl}/api/actions/rollback`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Dashboard integration rollback test" }),
      });
      assert.equal(rollbackRes.status, 202);

      // 7. OpenCode Go auth API saves masked key & model override
      const prevAuthPath = process.env.PHOENIX_OPENCODE_AUTH_PATH;
      const prevApiKey = process.env.OPENCODE_API_KEY;
      process.env.PHOENIX_OPENCODE_AUTH_PATH = join(runtimeDir, "opencode-auth.json");
      delete process.env.OPENCODE_API_KEY;
      try {
        const saveRes = await fetch(`${baseUrl}/api/auth/opencode`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            apiKey: "sk-opencode-test-9876",
            provider: "opencode-go",
            modelId: "deepseek-v4.1-flash",
            restart: false,
          }),
        });
        assert.equal(saveRes.status, 200);
        const saved = (await saveRes.json()) as {
          ok: boolean;
          status: {
            configured: boolean;
            source: string;
            maskedKey: string;
            modelConfig: { provider: string; modelId: string };
          };
        };
        assert.equal(saved.ok, true);
        assert.equal(saved.status.configured, true);
        assert.equal(saved.status.source, "opencode-auth-json");
        assert.equal(saved.status.maskedKey, "sk-o…9876");
        assert.equal(saved.status.modelConfig.provider, "opencode-go");
        assert.equal(saved.status.modelConfig.modelId, "deepseek-v4.1-flash");

        const clearRes = await fetch(`${baseUrl}/api/auth/opencode`, { method: "DELETE" });
        assert.equal(clearRes.status, 200);
        const cleared = (await clearRes.json()) as { status: { configured: boolean } };
        assert.equal(cleared.status.configured, false);

        // 8. GET/PUT /api/config
        const cfgPayload = {
          version: 1,
          model: { provider: "opencode-go", modelId: "deepseek-v4.1-flash" },
          harness: {
            steeringMode: "one-at-a-time",
            followUpMode: "one-at-a-time",
            retry: { enabled: true, maxRetries: 3, baseDelayMs: 1000 },
            compaction: {
              enabled: true,
              reserveTokens: 16384,
              keepRecentTokens: 20000,
              backgroundTokens: 32768,
            },
          },
          tools: {
            enableCodingTools: true,
            enableShell: true,
            enableCustomTools: true,
            bashTimeoutMs: 120000,
          },
          roles: {
            allowlistOnly: true,
            defaultRole: "guest",
            users: { "12345": { role: "owner", persona: "main" } },
          },
          personas: { defaultPersona: "main" },
        };

        const putCfg = await fetch(`${baseUrl}/api/config`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ config: cfgPayload }),
        });
        assert.equal(putCfg.status, 200);

        const getCfg = await fetch(`${baseUrl}/api/config`);
        assert.equal(getCfg.status, 200);
        const cfgResp = (await getCfg.json()) as {
          config: { model: { modelId: string }; personas: { defaultPersona: string } };
        };
        assert.equal(cfgResp.config.model.modelId, "deepseek-v4.1-flash");
        assert.equal(cfgResp.config.personas.defaultPersona, "main");

        // 9. GET /api/audit contains boot and swap entries
        const auditRes = await fetch(`${baseUrl}/api/audit?limit=20`);
        assert.equal(auditRes.status, 200);
        const auditData = (await auditRes.json()) as { events: { type: string }[] };
        assert.ok(auditData.events.some((e) => e.type === "swap"));
        assert.ok(auditData.events.some((e) => e.type === "boot"));

        // 10. GET /api/usage returns snapshot
        const usageRes = await fetch(`${baseUrl}/api/usage`);
        assert.equal(usageRes.status, 200);

        // 11. POST /api/actions/backup + GET /api/backups + download
        const db = new DatabaseSync(join(runtimeDir, "data", "agent.sqlite"));
        db.exec("CREATE TABLE IF NOT EXISTS test_kv (k TEXT PRIMARY KEY, v TEXT);");
        db.exec("INSERT OR REPLACE INTO test_kv VALUES ('hello', 'phoenix');");
        db.close();

        const bkPost = await fetch(`${baseUrl}/api/actions/backup`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        });
        assert.equal(bkPost.status, 201);
        const bkCreated = (await bkPost.json()) as { ok: boolean; backup: { name: string } };
        assert.equal(bkCreated.ok, true);

        const bkList = await fetch(`${baseUrl}/api/backups`);
        assert.equal(bkList.status, 200);
        const bkListData = (await bkList.json()) as { backups: { name: string }[] };
        assert.ok(bkListData.backups.some((b) => b.name === bkCreated.backup.name));

        const bkDownload = await fetch(
          `${baseUrl}/api/backups/${encodeURIComponent(bkCreated.backup.name)}`,
        );
        assert.equal(bkDownload.status, 200);
        const bytes = new Uint8Array(await bkDownload.arrayBuffer());
        assert.ok(bytes.byteLength > 0);

        // Path traversal attempt is rejected
        const badDownload = await fetch(`${baseUrl}/api/backups/..%2Fdeploy-state.json`);
        assert.equal(badDownload.status, 404);
      } finally {
        if (prevAuthPath === undefined) delete process.env.PHOENIX_OPENCODE_AUTH_PATH;
        else process.env.PHOENIX_OPENCODE_AUTH_PATH = prevAuthPath;
        if (prevApiKey !== undefined) process.env.OPENCODE_API_KEY = prevApiKey;
      }
    } finally {
      await dashboard.stop();
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("enforces dashboard bearer token, content-type, and same-origin mutation guards", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-dash-auth-"));
    const paths = getWatchdogPaths(runtimeDir);
    writeHealthyAgent(paths.blueDir);
    writeHealthyAgent(paths.greenDir);

    const supervisor = new WatchdogSupervisor({
      runtimeDir,
      bootGraceMs: 1_500,
      heartbeatPollMs: 40,
      heartbeatStaleMs: 1_500,
      silent: true,
    });

    const dashboard = createDashboardServer(supervisor, {
      host: "127.0.0.1",
      port: 0,
      authToken: "secret-token-123",
    });

    try {
      const { host, port } = await dashboard.start();
      const baseUrl = `http://${host}:${port}`;

      // The dashboard answers even when no agent is running.
      const healthRes = await fetch(`${baseUrl}/healthz`);
      assert.equal(healthRes.status, 503);
      assert.equal((await fetch(baseUrl)).status, 200);

      // /api/status requires token
      const unauthRes = await fetch(`${baseUrl}/api/status`);
      assert.equal(unauthRes.status, 401);

      const authRes = await fetch(`${baseUrl}/api/status`, {
        headers: { authorization: "Bearer secret-token-123" },
      });
      assert.equal(authRes.status, 200);

      // POST without application/json is rejected with 415
      const badTypeRes = await fetch(`${baseUrl}/api/actions/restart`, {
        method: "POST",
        headers: { authorization: "Bearer secret-token-123" },
      });
      assert.equal(badTypeRes.status, 415);

      // Cross-origin POST is rejected with 403
      const crossOriginRes = await fetch(`${baseUrl}/api/actions/restart`, {
        method: "POST",
        headers: {
          authorization: "Bearer secret-token-123",
          "content-type": "application/json",
          origin: "https://evil.example",
        },
        body: "{}",
      });
      assert.equal(crossOriginRes.status, 403);
    } finally {
      await dashboard.stop();
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

function controlProxyFixture(t: TestContext) {
  const runtimeDir = mkdtempSync(join(tmpdir(), "phx-"));
  const supervisor = new WatchdogSupervisor({ runtimeDir, silent: true });
  const dashboard = createDashboardServer(supervisor, {
    authToken: "control-test-token",
    maxSseClients: 1,
    port: 0,
  });
  const { dataDir } = supervisor.paths;
  mkdirSync(dataDir, { recursive: true });
  t.after(async () => {
    try {
      await dashboard.stop();
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
  return { dashboard, socketPath: join(dataDir, "phoenix-control.sock") };
}

async function listenOnSocket(server: Server, socketPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
}

async function closeSocketServer(server: Server): Promise<void> {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe("Watchdog control UI proxy", () => {
  it("authenticates, sanitizes and allowlists every agent request", async (t) => {
    const { dashboard, socketPath } = controlProxyFixture(t);
    const requests: string[] = [];
    const agent = createServer((req, res) => {
      requests.push(req.url ?? "");
      assert.equal(req.headers.authorization, undefined);
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "unexpected=1",
        "x-internal-path": socketPath,
      });
      res.end(JSON.stringify({ ok: true }));
    });
    await listenOnSocket(agent, socketPath);
    t.after(() => closeSocketServer(agent));
    const { host, port } = await dashboard.start();
    const base = `http://${host}:${port}/api/control/v1`;
    const headers = { authorization: "Bearer control-test-token" };
    const transcript = "/sessions/agent%3Amain%3Amain/transcript";

    assert.equal((await fetch(base + "/sessions")).status, 401);
    assert.equal((await fetch(base + "/private", { headers })).status, 404);
    assert.equal((await fetch(base + "/sessions/%2Fprivate/transcript", { headers })).status, 404);
    assert.equal((await fetch(base + "/sessions/12/transcript", { headers })).status, 404);
    assert.equal(
      (await fetch(base + "/sessions/agent:main:main/transcript", { headers })).status,
      404,
    );
    assert.equal((await fetch(base + "/sessions", { headers, method: "PUT" })).status, 405);
    assert.deepEqual(requests, []);

    const allowed = await fetch(
      base + transcript + "?limit=10000&before=42&token=control-test-token&redirect=/private",
    );
    assert.equal(allowed.status, 200);
    assert.deepEqual(await allowed.json(), { ok: true });
    assert.equal(allowed.headers.get("set-cookie"), null);
    assert.equal(allowed.headers.get("x-internal-path"), null);
    assert.match(allowed.headers.get("cache-control") ?? "", /no-store/);
    const malformed = await fetch(base + transcript + "?limit=-9&before=../../private", {
      headers,
    });
    assert.equal(malformed.status, 200);
    await malformed.text();
    assert.deepEqual(requests, [
      "/v1" + transcript + "?limit=50&before=42",
      "/v1" + transcript + "?limit=1",
    ]);
  });

  it("forwards allowlisted chat mutations with their bodies", async (t) => {
    const { dashboard, socketPath } = controlProxyFixture(t);
    const seen: { url: string; method: string; body: string }[] = [];
    const agent = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        seen.push({ url: req.url ?? "", method: req.method ?? "", body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await listenOnSocket(agent, socketPath);
    t.after(() => closeSocketServer(agent));
    const { host, port } = await dashboard.start();
    const base = `http://${host}:${port}/api/control/v1`;
    const headers = {
      authorization: "Bearer control-test-token",
      "content-type": "application/json",
    };
    const mutation = async (path: string, body: unknown) => {
      const response = await fetch(base + path, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      await response.text();
      return response.status;
    };
    const main = "/sessions/agent%3Amain%3Amain";

    assert.equal(await mutation("/sessions", { title: "Web planning" }), 200);
    for (const path of [
      `${main}/prompt`,
      `${main}/actions/steer`,
      `${main}/actions/abort`,
      `${main}/actions/compact`,
      "/approvals/req-1",
    ]) {
      assert.equal(
        await mutation(path, {
          requestId: "web:1",
          text: "go",
          action: "abort",
          allow: true,
          actor: "owner",
        }),
        200,
        path,
      );
    }
    assert.equal(await mutation("/private", { title: "x" }), 404);
    assert.equal(await mutation("/sessions/%2Fprivate/prompt", { text: "x" }), 404);
    assert.equal(await mutation("/approvals/bad id", { allow: true }), 404);
    const tooLarge = await fetch(base + "/sessions", {
      method: "POST",
      headers,
      body: "x".repeat(70 * 1024),
    });
    assert.equal(tooLarge.status, 413);
    await tooLarge.text();

    assert.deepEqual(
      seen.map(({ url, method }) => ({ url, method })),
      [
        { url: "/v1/sessions", method: "POST" },
        { url: "/v1/sessions/agent%3Amain%3Amain/prompt", method: "POST" },
        { url: "/v1/sessions/agent%3Amain%3Amain/actions/steer", method: "POST" },
        { url: "/v1/sessions/agent%3Amain%3Amain/actions/abort", method: "POST" },
        { url: "/v1/sessions/agent%3Amain%3Amain/actions/compact", method: "POST" },
        { url: "/v1/approvals/req-1", method: "POST" },
      ],
    );
    assert.deepEqual(JSON.parse(seen[0]!.body), { title: "Web planning" });
  });

  it("ends stale agent streams and accepts a fresh stream after restart", async (t) => {
    const { dashboard, socketPath } = controlProxyFixture(t);
    const { host, port } = await dashboard.start();
    const url = `http://${host}:${port}/api/control/v1/events?session=agent%3Amain%3Amain&token=control-test-token`;
    const signal = AbortSignal.timeout(4_000);
    const missing = await fetch(url, { signal });
    assert.equal(missing.status, 503);
    assert.deepEqual(await missing.json(), { error: "Agent control adapter unavailable" });

    const serve = async (label: string) => {
      const agent = createServer((req, res) => {
        assert.equal(req.url, "/v1/events?session=agent%3Amain%3Amain");
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: snapshot\ndata: ${label}\n\n`);
      });
      await listenOnSocket(agent, socketPath);
      t.after(() => closeSocketServer(agent));
      return agent;
    };
    const original = await serve("original");
    const initial = await fetch(url, { signal });
    assert.equal(initial.status, 200);
    const reader = initial.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /data: original/);
    assert.equal((await fetch(url, { signal })).status, 503);
    await closeSocketServer(original);
    await assert.rejects(reader.read(), (error: Error) => error.name === "TypeError");

    await serve("replacement");
    const replacement = await fetch(url, { signal });
    assert.equal(replacement.status, 200);
    const next = replacement.body!.getReader();
    assert.match(new TextDecoder().decode((await next.read()).value), /data: replacement/);
    await next.cancel();
  });
});
