import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import { createDashboardServer } from "../src/dashboard.ts";
import { getWatchdogPaths } from "../src/state.ts";
import { type WatchdogSnapshot, WatchdogSupervisor } from "../src/watchdog.ts";
import { rawGet, waitFor, writeHealthyAgent } from "./dashboard-test-support.ts";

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
