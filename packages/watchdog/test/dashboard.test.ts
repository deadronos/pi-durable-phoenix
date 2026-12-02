import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingHttpHeaders, request, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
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

const number = (value: string | undefined): number => Number(value?.replaceAll("_", ""));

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
      const snapshot = (await statusRes.json()) as WatchdogSnapshot & {
        sse?: { clients: number; droppedEvents: number };
      };
      assert.equal(snapshot.deployState.activeSlot, "blue");
      assert.equal(snapshot.process.healthy, true);
      // #139 review: the SSE drop counter has a reader, so "this client was behind" is observable.
      assert.equal(snapshot.sse?.clients, 0);
      assert.equal(snapshot.sse?.droppedEvents, 0);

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
      const prevPiAuthPath = process.env.PHOENIX_PI_AUTH_PATH;
      const prevApiKey = process.env.OPENCODE_API_KEY;
      process.env.PHOENIX_OPENCODE_AUTH_PATH = join(runtimeDir, "opencode-auth.json");
      // #131: the resolver falls back to the pi CLI store, which exists on a real machine. Pin it
      // to an empty temp path so "cleared" really means "no credential anywhere".
      process.env.PHOENIX_PI_AUTH_PATH = join(runtimeDir, "pi-auth.json");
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
            fingerprint: string;
            storeConfigured: boolean;
            modelConfig: { provider: string; modelId: string };
          };
        };
        assert.equal(saved.ok, true);
        assert.equal(saved.status.configured, true);
        assert.equal(saved.status.source, "opencode-auth-json");
        assert.equal(saved.status.storeConfigured, true);
        // #140 P2-1: the response identifies the key by fingerprint, never by part of the value.
        assert.match(saved.status.fingerprint, /^sha256:[0-9a-f]{8} len:\d+$/);
        assert.equal(JSON.stringify(saved).includes("sk-o"), false);
        assert.equal(JSON.stringify(saved).includes("9876"), false);
        assert.equal(saved.status.modelConfig.provider, "opencode-go");
        assert.equal(saved.status.modelConfig.modelId, "deepseek-v4.1-flash");

        const clearRes = await fetch(`${baseUrl}/api/auth/opencode`, {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          // A clear takes the same `restart` flag the save path always had.
          body: JSON.stringify({ restart: false }),
        });
        assert.equal(clearRes.status, 200);
        const cleared = (await clearRes.json()) as {
          status: { configured: boolean; storeConfigured: boolean; removedEntries: unknown[] };
        };
        assert.equal(cleared.status.configured, false);
        assert.equal(cleared.status.storeConfigured, false);
        assert.deepEqual(
          cleared.status.removedEntries,
          [
            {
              entryKey: "opencode-go",
              fingerprint:
                // eslint-disable-next-line no-useless-escape
                (saved.status as unknown as { fingerprint: string }).fingerprint,
            },
          ],
          "the clear reports which entry it removed, by fingerprint",
        );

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
            loopGuard: { softAfter: 6, hardAfter: 6 },
          },
          telegram: { showThinking: "live" },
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

        // #146 review P2-1: the write path must reject what the agent's schema rejects, or the
        // editor stores a config the agent then discards wholesale on the next read.
        for (const bad of [
          { telegram: { showThinking: "sometimes" } },
          { telegram: { showThinking: ["off"] } },
          { tools: { loopGuard: { softAfter: 6, hardAfter: 4 } } },
        ]) {
          const rejected = await fetch(`${baseUrl}/api/config`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ config: { ...cfgPayload, ...bad } }),
          });
          assert.equal(rejected.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
          const error = (await rejected.json()) as { error: string };
          if ("telegram" in bad) {
            assert.equal(
              error.error,
              'Config telegram.showThinking must be "off", "live" or "final".',
            );
          } else {
            assert.equal(
              error.error,
              "Config tools.loopGuard.hardAfter must be greater than or equal to softAfter.",
            );
          }
        }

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
        if (prevPiAuthPath === undefined) delete process.env.PHOENIX_PI_AUTH_PATH;
        else process.env.PHOENIX_PI_AUTH_PATH = prevPiAuthPath;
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

describe("Watchdog dashboard hardening (#107)", () => {
  it("sends baseline security headers and enforces upgrade guards", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-dash-hard-"));
    const supervisor = new WatchdogSupervisor({ runtimeDir, silent: true });
    const dashboard = createDashboardServer(supervisor, {
      host: "127.0.0.1",
      port: 0,
      authToken: "upgrade-token",
    });
    try {
      const { host, port } = await dashboard.start();

      const html = await fetch(`http://${host}:${port}/`);
      assert.equal(html.status, 200);
      assert.equal(html.headers.get("x-frame-options"), "DENY");
      assert.equal(html.headers.get("x-content-type-options"), "nosniff");
      assert.equal(html.headers.get("referrer-policy"), "no-referrer");
      assert.match(html.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
      await html.text();

      // No token: the upgrade is refused before the desktop proxy sees it.
      assert.match(
        await rawUpgrade(port, "/desktop/websockify", { host: `127.0.0.1:${port}` }),
        /^HTTP\/1\.1 401/,
      );
      // Bearer token but a hostile Origin: Cross-Site WebSocket Hijacking attempt.
      assert.match(
        await rawUpgrade(port, "/desktop/websockify", {
          host: `127.0.0.1:${port}`,
          authorization: "Bearer upgrade-token",
          origin: "https://evil.example",
        }),
        /^HTTP\/1\.1 403/,
      );
      // Bad Host header, with a valid token.
      assert.match(
        await rawUpgrade(port, "/desktop/websockify", {
          host: "evil.example",
          authorization: "Bearer upgrade-token",
        }),
        /^HTTP\/1\.1 403/,
      );
      // Authorized, same-origin upgrade: the desktop proxy takes over (no VNC server here, so the
      // answer is its 502, not a dashboard rejection).
      assert.doesNotMatch(
        await rawUpgrade(port, "/desktop/websockify", {
          host: `127.0.0.1:${port}`,
          authorization: "Bearer upgrade-token",
          origin: `http://127.0.0.1:${port}`,
        }),
        /^HTTP\/1\.1 (401|403)/,
      );
    } finally {
      await dashboard.stop();
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("answers a malformed backup name and an oversized body without crashing", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-dash-bad-"));
    const supervisor = new WatchdogSupervisor({ runtimeDir, silent: true });
    const dashboard = createDashboardServer(supervisor, { host: "127.0.0.1", port: 0 });
    try {
      const { host, port } = await dashboard.start();
      const base = `http://${host}:${port}`;

      // Percent-encoded garbage used to throw out of the request handler (URIError).
      const badPath = await fetch(`${base}/api/backups/%E0%A4%A`);
      assert.equal(badPath.status, 400);
      await badPath.text();

      // The dashboard is still serving: a crash here would have killed the process.
      assert.equal((await fetch(`${base}/api/backups`)).status, 200);

      const huge = await fetch(`${base}/api/actions/swap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "x".repeat(70 * 1024) }),
      });
      assert.equal(huge.status, 413);
      await huge.text();

      const stillAlive = await fetch(`${base}/healthz`);
      assert.ok([200, 503].includes(stillAlive.status));
      await stillAlive.text();
    } finally {
      await dashboard.stop();
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("rejects a POST control mutation that is not declared as JSON", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-dash-ct-"));
    const supervisor = new WatchdogSupervisor({ runtimeDir, silent: true });
    const dashboard = createDashboardServer(supervisor, {
      host: "127.0.0.1",
      port: 0,
      authToken: "ct-token",
    });
    try {
      const { host, port } = await dashboard.start();
      const res = await fetch(`http://${host}:${port}/api/control/v1/sessions`, {
        method: "POST",
        headers: { authorization: "Bearer ct-token", "content-type": "text/plain" },
        body: "{}",
      });
      assert.equal(res.status, 415);
      await res.text();

      // DELETE is a body-carrying mutation route too (/api/auth/opencode), so it gets the same
      // guard instead of being the one method that slipped past it.
      const del = await fetch(`http://${host}:${port}/api/auth/opencode`, {
        method: "DELETE",
        headers: { authorization: "Bearer ct-token" },
      });
      assert.equal(del.status, 415);
      await del.text();

      // #142: the clear handler resolves the credential store from `process.env`, so this request
      // used to write `{}` to the **live** store — 3 bytes, byte-identical to the file the issue
      // reports, and indistinguishable from an operator clearing the key. Sandbox the store for the
      // duration of the request; the guard refuses the real one from a test process either way.
      const savedHome = process.env.HOME;
      const savedXdg = process.env.XDG_DATA_HOME;
      process.env.HOME = runtimeDir;
      process.env.XDG_DATA_HOME = join(runtimeDir, "xdg");
      try {
        const delJson = await fetch(`http://${host}:${port}/api/auth/opencode`, {
          method: "DELETE",
          headers: { authorization: "Bearer ct-token", "content-type": "application/json" },
        });
        assert.equal(delJson.status, 200);
        await delJson.text();
        // Nothing was written anywhere real: the temp store had no key to remove.
        assert.equal(existsSync(join(runtimeDir, "xdg", "opencode", "auth.json")), false);
      } finally {
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
        if (savedXdg === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = savedXdg;
      }
    } finally {
      await dashboard.stop();
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("refuses to clear a credential store outside the sandbox, and leaves it untouched (#142)", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-dash-guard-"));
    // A scratch store outside os.tmpdir(): the shape of the live path, without being it.
    const scratch = mkdtempSync(join("/var/tmp", "phoenix-142-dash-"));
    const scratchStore = join(scratch, "auth.json");
    writeFileSync(
      scratchStore,
      `${JSON.stringify({ "opencode-go": { type: "api", key: "oc_test" } }, null, 2)}\n`,
    );
    const bytesBefore = readFileSync(scratchStore, "utf8");
    const mtimeBefore = statSync(scratchStore).mtimeMs;
    const savedPath = process.env.PHOENIX_OPENCODE_AUTH_PATH;
    process.env.PHOENIX_OPENCODE_AUTH_PATH = scratchStore;

    const supervisor = new WatchdogSupervisor({ runtimeDir, silent: true });
    const dashboard = createDashboardServer(supervisor, {
      host: "127.0.0.1",
      port: 0,
      authToken: "guard-token",
    });
    try {
      const { host, port } = await dashboard.start();
      const res = await fetch(`http://${host}:${port}/api/auth/opencode`, {
        method: "DELETE",
        headers: { authorization: "Bearer guard-token", "content-type": "application/json" },
      });
      // 409 + the reason, not 200 + an emptied store, and not an opaque 500.
      assert.equal(res.status, 409);
      const body = (await res.json()) as { error?: string };
      assert.match(body.error ?? "", /from a test process/);
      assert.match(body.error ?? "", /auth\.json/);

      assert.equal(readFileSync(scratchStore, "utf8"), bytesBefore);
      assert.equal(statSync(scratchStore).mtimeMs, mtimeBefore);
    } finally {
      if (savedPath === undefined) delete process.env.PHOENIX_OPENCODE_AUTH_PATH;
      else process.env.PHOENIX_OPENCODE_AUTH_PATH = savedPath;
      await dashboard.stop();
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

/** Send an upgrade request over a raw socket and return the first chunk of the response. */
async function rawUpgrade(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<string> {
  return await new Promise<string>((resolve) => {
    const socket = connect(port, "127.0.0.1");
    let data = "";
    const finish = (value: string) => {
      socket.destroy();
      resolve(value);
    };
    socket.on("connect", () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        "",
        "",
      ];
      socket.write(lines.join("\r\n"));
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (data.includes("\r\n")) finish(data);
    });
    socket.on("close", () => resolve(data));
    socket.on("error", () => resolve(data));
    setTimeout(() => finish(data), 2_000);
  });
}

describe("Watchdog dashboard request errors (#107)", () => {
  it("answers a throwing handler with 500 JSON instead of crashing the process", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-dash-throw-"));
    const supervisor = new WatchdogSupervisor({ runtimeDir, silent: true });
    const fake = Object.create(supervisor) as WatchdogSupervisor;
    Object.defineProperty(fake, "getSnapshot", {
      value: () => {
        throw new Error("snapshot exploded");
      },
    });
    const dashboard = createDashboardServer(fake, { host: "127.0.0.1", port: 0 });
    try {
      const { host, port } = await dashboard.start();
      const logged: string[] = [];
      const originalError = console.error;
      console.error = (...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      };
      let res: Response;
      try {
        res = await fetch(`http://${host}:${port}/api/status`);
      } finally {
        console.error = originalError;
      }
      assert.equal(res.status, 500);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, "Internal server error", "internals must not reach the client");
      assert.doesNotMatch(body.error, /snapshot exploded/);
      assert.ok(
        logged.some((line) => line.includes("snapshot exploded")),
        "the detail must still be logged",
      );
      // Still serving afterwards: the rejection was handled, not fatal.
      assert.ok([200, 503].includes((await fetch(`http://${host}:${port}/healthz`)).status));
    } finally {
      await dashboard.stop();
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

function rawGet(
  port: number,
  path: string,
  headers: Record<string, string>,
  method: "GET" | "HEAD" = "GET",
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

describe("Dashboard shell compression and caching (#118)", () => {
  it("serves one gzipped shell with Vary, a stable ETag and 304 revalidation", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-dash-gzip-"));
    const supervisor = new WatchdogSupervisor({ runtimeDir, silent: true });
    const dashboard = createDashboardServer(supervisor, { host: "127.0.0.1", port: 0 });
    try {
      const { port } = await dashboard.start();

      const identity = await rawGet(port, "/", {});
      assert.equal(identity.status, 200);
      assert.equal(identity.headers["content-encoding"], undefined);
      assert.equal(identity.headers.vary, "Accept-Encoding");
      assert.equal(identity.headers["cache-control"], "no-cache");
      assert.equal(Number(identity.headers["content-length"]), identity.body.length);
      // A weak validator: identity and gzip share one, because they are one representation.
      assert.equal(identity.headers.etag?.startsWith('W/"'), true);

      const compressed = await rawGet(port, "/", { "accept-encoding": "gzip, deflate, br" });
      assert.equal(compressed.status, 200);
      assert.equal(compressed.headers["content-encoding"], "gzip");
      assert.equal(compressed.headers.vary, "Accept-Encoding");
      assert.equal(compressed.headers.etag, identity.headers.etag, "same bytes, same validator");
      assert.equal(Number(compressed.headers["content-length"]), compressed.body.length);
      assert.equal(identity.body.length, Buffer.byteLength(identity.body.toString("utf8")));
      assert.equal(gunzipSync(compressed.body).toString("utf8"), identity.body.toString("utf8"));
      assert.ok(
        compressed.body.length < identity.body.length * 0.4,
        `gzip ${compressed.body.length} bytes vs ${identity.body.length} identity bytes`,
      );

      // A browser that already has the shell gets 304 with no body — the point of the ETag.
      const revalidated = await rawGet(port, "/", {
        "accept-encoding": "gzip",
        "if-none-match": identity.headers.etag as string,
      });
      assert.equal(revalidated.status, 304);
      assert.equal(revalidated.body.length, 0);

      // `gzip;q=0` means "not acceptable": degrade to identity instead of ignoring the client.
      const refused = await rawGet(port, "/", { "accept-encoding": "gzip;q=0" });
      assert.equal(refused.status, 200);
      assert.equal(refused.headers["content-encoding"], undefined);

      // `If-None-Match: *` means "any current representation" and must revalidate, not re-download.
      const anyMatch = await rawGet(port, "/", { "if-none-match": "*" });
      assert.equal(anyMatch.status, 304);
      // A weak client copy revalidates against the weak server validator.
      const weakCopy = await rawGet(port, "/", {
        "if-none-match": `W/${identity.headers.etag?.replace(/^W\//, "")}`,
      });
      assert.equal(weakCopy.status, 304, "weak and weak-but-differently-written compare equal");

      // `HEAD /` is the same route without a body (#139 review: it used to fall through to the 404).
      const head = await rawGet(port, "/", {}, "HEAD");
      assert.equal(head.status, 200);
      assert.equal(head.body.length, 0);
      assert.equal(head.headers.etag, identity.headers.etag);
      assert.equal(head.headers["content-length"], identity.headers["content-length"]);
    } finally {
      await dashboard.stop();
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

describe("Control proxy stream timeout (#118)", () => {
  it("assumes the agent's real SSE heartbeat and tolerates several missed ones", () => {
    const proxy = readFileSync(new URL("../src/agent-control-proxy.ts", import.meta.url), "utf8");
    const adapter = readFileSync(
      new URL("../../agent/src/control-ui-adapter.ts", import.meta.url),
      "utf8",
    );

    const agentHeartbeat = number(/const EVENT_HEARTBEAT_MS = ([\d_]+);/.exec(adapter)?.[1]);
    const assumedHeartbeat = number(/const AGENT_HEARTBEAT_MS = ([\d_]+);/.exec(proxy)?.[1]);
    const multiplier = number(
      /const STREAM_INACTIVITY_TIMEOUT_MS = AGENT_HEARTBEAT_MS \* ([\d_]+);/.exec(proxy)?.[1],
    );

    assert.ok(agentHeartbeat > 0, "the agent must still export a heartbeat interval");
    assert.equal(
      assumedHeartbeat,
      agentHeartbeat,
      "the proxy's heartbeat assumption drifted from the agent: re-check the stream timeout",
    );
    assert.ok(multiplier >= 4, "a live stream must survive several late heartbeats");
  });
});
