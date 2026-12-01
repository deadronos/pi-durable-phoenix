import assert from "node:assert/strict";
import { once } from "node:events";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { CONTROL_UI_SOCKET_NAME, MAIN_SESSION_KEY } from "@pi-phoenix/core";
import { type ControlUiEventSink } from "../src/control-ui-projection.ts";

const encodedMain = encodeURIComponent(MAIN_SESSION_KEY);

function socketRequest(
  socketPath: string,
  path: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    request({ socketPath, path, ...options }, resolve)
      .on("error", reject)
      .end();
  });
}

async function json(response: IncomingMessage) {
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString()) as unknown;
}

async function fixture(t: TestContext) {
  const dataDir = mkdtempSync("/tmp/phx-sock-");
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let sink: ControlUiEventSink | undefined;
  let detached = 0;
  let requestSeen: unknown;
  const capabilities = {
    sessionsRead: true,
    transcriptRead: true,
    events: true,
    prompts: false,
    steer: false,
    cancel: false,
    compact: false,
    approvals: false,
  };
  const runtime = {
    config: { dataDir },
    controlUiCapabilities: () => capabilities,
    controlUiSnapshot: async () => ({ sessions: [] }),
    controlUiTranscript: async (key: string, query: unknown) => {
      requestSeen = query;
      return key === MAIN_SESSION_KEY ? { entries: [], nextBefore: null } : undefined;
    },
    controlUiObserve: async (key: string | undefined, observer: ControlUiEventSink) => {
      if (key !== undefined && key !== MAIN_SESSION_KEY) return undefined;
      sink = observer;
      observer.emit({ type: "snapshot", data: { sessions: [] } });
      return () => {
        detached += 1;
      };
    },
  };
  const { createControlUiAdapter } = await import("../src/control-ui-adapter.ts");
  return {
    dataDir,
    runtime,
    capabilities,
    createControlUiAdapter,
    sink: () => sink,
    detached: () => detached,
    requestSeen: () => requestSeen,
  };
}

it("serves only the fixed read routes on an owner-only Unix socket", async (t) => {
  const f = await fixture(t);
  const adapter = f.createControlUiAdapter(f.runtime);
  const { socketPath } = await adapter.start();
  t.after(() => adapter.stop());
  assert.equal(socketPath, join(f.dataDir, CONTROL_UI_SOCKET_NAME));
  assert.equal(lstatSync(socketPath).mode & 0o777, 0o600);
  assert.deepEqual(await json(await socketRequest(socketPath, "/v1/capabilities")), f.capabilities);
  assert.deepEqual(await json(await socketRequest(socketPath, "/v1/sessions")), { sessions: [] });
  assert.deepEqual(
    await json(
      await socketRequest(
        socketPath,
        `/v1/sessions/${encodedMain}/transcript?limit=99999&before=999`,
      ),
    ),
    { entries: [], nextBefore: null },
  );
  assert.deepEqual(f.requestSeen(), { limit: 50, before: "999" });
  for (const [path, statusCode] of [
    ["/v1/sessions/agent%3Amain%3Amissing/transcript", 404],
    ["/v1/sessions/agent%3Amain%3Amain%2F../transcript", 404],
    ["/v1/sessions/agent%3Amain%3Amain/transcript?before=%2Fetc%2Fpasswd", 400],
    ["/v1/events?session=agent%3Amain%3Amissing", 404],
    ["/v1/unknown", 404],
  ] as const) {
    const response = await socketRequest(socketPath, path);
    assert.equal(response.statusCode, statusCode, path);
    await json(response);
  }
  const mutation = await socketRequest(socketPath, "/v1/sessions", { method: "POST" });
  assert.equal(mutation.statusCode, 405);
  await json(mutation);
  const huge = await socketRequest(socketPath, "/v1/sessions", {
    headers: { "content-length": String(65_537) },
  });
  assert.equal(huge.statusCode, 413);
  await json(huge);
});

it("ends event streams and detaches observers on adapter stop", async (t) => {
  const f = await fixture(t);
  const adapter = f.createControlUiAdapter(f.runtime);
  const { socketPath } = await adapter.start();
  t.after(() => adapter.stop());
  const response = await socketRequest(socketPath, `/v1/events?session=${encodedMain}`);
  assert.equal(response.statusCode, 200);
  assert.match(String(response.headers["content-type"]), /^text\/event-stream/);
  const stream = response[Symbol.asyncIterator]();
  assert.match(String((await stream.next()).value), /event: snapshot\ndata: {"sessions":\[\]}/);
  f.sink()?.emit({
    type: "session",
    data: {
      key: MAIN_SESSION_KEY,
      live: {
        status: "running",
        tools: [{ name: "bash", status: "running", droppedLines: 5 }],
      },
    },
  });
  assert.match(String((await stream.next()).value), /event: session\ndata: .*"droppedLines":5/);
  const closed = once(response, "close");
  await adapter.stop();
  assert.equal((await stream.next()).done, true);
  await closed;
  assert.equal(f.detached(), 1);
  assert.throws(() => lstatSync(socketPath), { code: "ENOENT" });
  assert.equal((await adapter.start()).socketPath, socketPath);
});

it("preserves regular files at the configured socket path", async (t) => {
  const f = await fixture(t);
  const path = join(f.dataDir, CONTROL_UI_SOCKET_NAME);
  writeFileSync(path, "keep");
  const adapter = f.createControlUiAdapter(f.runtime);
  await assert.rejects(adapter.start());
  assert.equal(lstatSync(path).isFile(), true);
});

it("keeps a stream open across a large valid transcript frame", { timeout: 5_000 }, async (t) => {
  const f = await fixture(t);
  const adapter = f.createControlUiAdapter(f.runtime);
  const { socketPath } = await adapter.start();
  t.after(() => adapter.stop());
  const response = await socketRequest(socketPath, `/v1/events?session=${encodedMain}`);
  t.after(() => {
    response.destroy();
  });

  const text = "a".repeat(4_096);
  f.sink()?.emit({
    type: "transcript",
    data: {
      entries: Array.from({ length: 50 }, (_, index) => ({
        id: String(index + 1),
        role: "assistant",
        source: "telegram",
        text,
      })),
      nextBefore: null,
    },
  });
  f.sink()?.emit({
    type: "session",
    data: {
      key: MAIN_SESSION_KEY,
      live: { status: "running", tools: [] },
    },
  });
  let received = "";
  for await (const chunk of response) {
    received += String(chunk);
    if (received.includes('"status":"running"')) {
      assert.match(received, /event: transcript\ndata: /);
      assert.ok(received.includes(text));
      return;
    }
  }
  assert.fail("Event stream ended before delivering the update after the large frame");
});

it("refuses paths exceeding the Unix socket limit before creating a socket", async (t) => {
  const f = await fixture(t);
  const dataDir = join(f.dataDir, "long-".repeat(25));
  mkdirSync(dataDir);
  const adapter = f.createControlUiAdapter({ ...f.runtime, config: { dataDir } });
  await assert.rejects(adapter.start(), /too long/);
  assert.deepEqual(readdirSync(dataDir), []);
});

it("refuses to take over a live adapter socket", async (t) => {
  const f = await fixture(t);
  const original = f.createControlUiAdapter(f.runtime);
  const { socketPath } = await original.start();
  t.after(() => original.stop());
  const competing = f.createControlUiAdapter(f.runtime);
  await assert.rejects(competing.start(), /already listening/);
  assert.deepEqual(await json(await socketRequest(socketPath, "/v1/capabilities")), f.capabilities);
});
