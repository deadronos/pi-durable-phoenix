import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import {
  closeSocketServer,
  controlProxyFixture,
  listenOnSocket,
  number,
} from "./dashboard-test-support.ts";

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

describe("Control proxy stream timeout (#118)", () => {
  it("assumes the agent's real SSE heartbeat and tolerates several missed ones", () => {
    const proxy = readFileSync(new URL("../src/agent-control-proxy.ts", import.meta.url), "utf8");
    const adapter = readFileSync(
      new URL("../../agent/src/control-ui/adapter.ts", import.meta.url),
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
