import assert from "node:assert/strict";
import { once } from "node:events";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { CONTROL_UI_SOCKET_NAME, MAIN_SESSION_KEY, type SessionRecord } from "@pi-phoenix/core";
import { type ControlUiEventSink } from "../src/control-ui/projection.ts";

const encodedMain = encodeURIComponent(MAIN_SESSION_KEY);

function socketRequest(
  socketPath: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<IncomingMessage> {
  const { body, ...rest } = options;
  return new Promise((resolve, reject) => {
    request({ socketPath, path, ...rest }, resolve)
      .on("error", reject)
      .end(body);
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
  let prompts = 0;
  let promptSeen: unknown;
  let aborted = 0;
  const approvals: { requestId: string; allow: boolean }[] = [];
  let created: unknown;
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
    controlUiSessionConversationId: async (key: string) =>
      key === MAIN_SESSION_KEY ? (1 as ConversationId) : undefined,
    abort: async () => {
      aborted += 1;
    },
    compact: async (instructions: string | undefined) =>
      instructions === undefined ? "Compaction completed." : `Compacted: ${instructions}`,
    resolveApproval: async (requestId: string, allow: boolean) => {
      approvals.push({ requestId, allow });
      return { ok: true, status: allow ? "approved" : "denied" };
    },
    createChatSession: async (input: unknown) => {
      created = input;
      return { key: "agent:main:chat-new", kind: "chat" } as unknown as SessionRecord;
    },
    enqueueControlUiPrompt: async (input: unknown) => {
      prompts += 1;
      promptSeen = input;
      return { requestId: "web:1", sessionKey: MAIN_SESSION_KEY, taskId: "7" };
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
  const { createControlUiAdapter } = await import("../src/control-ui/adapter.ts");
  return {
    dataDir,
    runtime,
    capabilities,
    createControlUiAdapter,
    sink: () => sink,
    detached: () => detached,
    requestSeen: () => requestSeen,
    prompts: () => prompts,
    promptSeen: () => promptSeen,
    aborted: () => aborted,
    approvals: () => approvals,
    created: () => created,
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
  const created = await socketRequest(socketPath, "/v1/sessions", {
    method: "POST",
    body: JSON.stringify({ title: "Web planning" }),
    headers: { "content-type": "application/json" },
  });
  assert.equal(created.statusCode, 201);
  assert.deepEqual(await json(created), { key: "agent:main:chat-new", kind: "chat" });
  assert.deepEqual(f.created(), { title: "Web planning" });
  const prompt = await socketRequest(socketPath, `/v1/sessions/${encodedMain}/prompt`, {
    method: "POST",
    body: JSON.stringify({ requestId: "web:1", text: "Deploy the staging slot" }),
    headers: { "content-type": "application/json" },
  });
  assert.equal(prompt.statusCode, 202);
  assert.equal(((await json(prompt)) as { requestId: string }).requestId, "web:1");
  assert.equal(f.prompts(), 1);
  assert.deepEqual(f.promptSeen(), {
    sessionKey: MAIN_SESSION_KEY,
    requestId: "web:1",
    text: "Deploy the staging slot",
    mode: "followUp",
  });
  const badPrompt = await socketRequest(socketPath, `/v1/sessions/${encodedMain}/prompt`, {
    method: "POST",
    body: JSON.stringify({ requestId: "web:2", text: "", mode: "reject" }),
  });
  assert.equal(badPrompt.statusCode, 400);
  await json(badPrompt);
  const tooLarge = await socketRequest(socketPath, `/v1/sessions/${encodedMain}/prompt`, {
    method: "POST",
    headers: { "content-length": String(65_537) },
  });
  assert.equal(tooLarge.statusCode, 413);
  await json(tooLarge);
  const chunked = await socketRequest(socketPath, `/v1/sessions/${encodedMain}/prompt`, {
    method: "POST",
    headers: { "transfer-encoding": "chunked" },
    body: JSON.stringify({ requestId: "web:chunked", text: "not accepted" }),
  });
  assert.equal(chunked.statusCode, 400);
  assert.deepEqual(await json(chunked), { error: "Chunked request bodies are not supported" });
  const deleteRoute = await socketRequest(socketPath, "/v1/sessions", { method: "DELETE" });
  assert.equal(deleteRoute.statusCode, 405);
  await json(deleteRoute);
  const huge = await socketRequest(socketPath, "/v1/sessions", {
    headers: { "content-length": String(65_537) },
  });
  assert.equal(huge.statusCode, 413);
  await json(huge);
});

it("routes session actions and approval decisions through the runtime", async (t) => {
  const f = await fixture(t);
  const adapter = f.createControlUiAdapter(f.runtime);
  const { socketPath } = await adapter.start();
  t.after(() => adapter.stop());
  const post = (path: string, body: unknown) =>
    socketRequest(socketPath, path, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    });
  const missingKey = encodeURIComponent("agent:main:chat-missing");

  const steer = await post(`/v1/sessions/${encodedMain}/actions/steer`, {
    requestId: "web:steer-1",
    text: "Focus on the deploy error",
  });
  assert.equal(steer.statusCode, 202);
  assert.equal((f.promptSeen() as { mode: string }).mode, "steer");

  assert.equal(
    (await post(`/v1/sessions/${missingKey}/actions/steer`, { requestId: "web:2", text: "x" }))
      .statusCode,
    404,
  );
  assert.equal(
    (await post(`/v1/sessions/${encodedMain}/actions/abort`, { action: "abort" })).statusCode,
    200,
  );
  assert.equal(f.aborted(), 1);
  const compact = await post(`/v1/sessions/${encodedMain}/actions/compact`, {
    action: "compact",
  });
  assert.equal(compact.statusCode, 200);
  assert.deepEqual(await json(compact), { ok: true, result: "Compaction completed." });
  assert.equal(
    (await post(`/v1/sessions/${missingKey}/actions/compact`, { action: "compact" })).statusCode,
    404,
  );

  const approval = await post("/v1/approvals/req-9", {
    allow: true,
    actor: "owner",
    reason: "looks safe",
  });
  assert.equal(approval.statusCode, 200);
  assert.deepEqual(f.approvals(), [{ requestId: "req-9", allow: true }]);
  assert.equal((await post("/v1/approvals/req-9", { allow: true })).statusCode, 400);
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

it("rejects a content-length that is not a non-negative integer", async () => {
  // Node's HTTP parser refuses such a header on the wire, so the guard is proven on the decision
  // the adapter makes: `NaN` must never read as "no body" (#112).
  const { declaredContentLength } = await import("../src/control-ui/adapter.ts");
  // The bug this guards against: `Number("abc")` is NaN, and `NaN > 0` is false, so a malformed
  // header read as "no body".
  assert.equal(Number("abc") > 0, false);
  assert.equal(declaredContentLength(undefined), 0);
  assert.equal(declaredContentLength("0"), 0);
  assert.equal(declaredContentLength("12"), 12);
  for (const header of ["abc", "1.5", "-1", "+5", "0x10", "", " 5", "1e3", "١٢"]) {
    assert.equal(declaredContentLength(header), undefined, header);
  }
});

it("logs a failed dispatch with redaction and answers 503", async (t) => {
  const f = await fixture(t);
  const secret = "Bearer sample-private-credential-1234";
  f.runtime.controlUiSnapshot = async () => {
    throw new Error(`snapshot failed: ${secret}`);
  };
  const adapter = f.createControlUiAdapter(f.runtime);
  const { socketPath } = await adapter.start();
  t.after(() => adapter.stop());
  const logged = t.mock.method(console, "error", () => undefined);

  const response = await socketRequest(socketPath, "/v1/sessions");
  assert.equal(response.statusCode, 503);
  assert.deepEqual(await json(response), { error: "Session state unavailable" });
  const line = logged.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
  assert.match(line, /Control UI request failed/);
  assert.match(line, /\[redacted/);
  assert.doesNotMatch(line, /sample-private-credential-1234/);
});
