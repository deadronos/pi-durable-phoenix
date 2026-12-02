import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createControlUiKit } from "../src/dashboard-ui-client-kit.ts";

describe("shared Control UI client kit (#162)", () => {
  it("exports shared DOM and session label helpers", () => {
    const node = { textContent: "", className: "" };
    const kit = createControlUiKit({
      document: {
        getElementById: (id) => id,
        createElement: () => node,
      },
    });
    assert.equal(kit.byId("chat-input"), "chat-input");
    assert.deepEqual(kit.element("span", "hello", "muted"), {
      textContent: "hello",
      className: "muted",
    });
    assert.equal(kit.label("awaiting-run"), "Awaiting run");
    assert.equal(kit.sessionStateLabel("running"), "Running");
    assert.equal(kit.sessionStateLabel("future-state"), "Unknown");
  });

  it("shares control JSON fetch and rejects non-success responses", async () => {
    const kit = createControlUiKit({
      document: { getElementById: () => null, createElement: () => null },
    });
    const payload = { ready: true };
    const calls: unknown[] = [];
    const apiFetch = async (url: string, init: { signal?: AbortSignal }) => {
      calls.push([url, init]);
      return { ok: true, status: 200, json: async () => payload };
    };
    assert.equal(await kit.readJson(apiFetch, "/api/control/v1", "/sessions"), payload);
    assert.deepEqual(calls, [["/api/control/v1/sessions", { signal: undefined }]]);
    await assert.rejects(
      kit.readJson(async () => ({ ok: false, status: 503, json: async () => null }), "/api", "/x"),
      (error: unknown) => error === 503,
    );
  });

  it("shares guarded SSE frame parsing and ignores malformed or stale frames", () => {
    class FakeStream {
      static CLOSED = 2;
      readyState = 1;
      onerror: (() => void) | null = null;
      handlers = new Map<string, (event: { data: string }) => void>();
      addEventListener(name: string, handler: (event: { data: string }) => void) {
        this.handlers.set(name, handler);
      }
      emit(name: string, data: string) {
        this.handlers.get(name)?.({ data });
      }
    }
    const kit = createControlUiKit({
      document: { getElementById: () => null, createElement: () => null },
    });
    let current = true;
    const seen: unknown[] = [];
    const stream = new FakeStream();
    const result = kit.openEventStream(
      stream,
      () => current,
      () => {},
      (listen) => {
        listen("session", (value) => seen.push(value));
      },
    );
    assert.equal(result, stream);
    stream.emit("session", '{"key":"a"}');
    stream.emit("session", "{");
    assert.deepEqual(seen, [{ key: "a" }]);
    current = false;
    stream.emit("session", '{"key":"stale"}');
    assert.deepEqual(seen, [{ key: "a" }]);
  });
});
