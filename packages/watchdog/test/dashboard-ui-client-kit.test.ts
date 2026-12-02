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

  it("renders Chat tool cards and keeps the reader near the bottom", () => {
    const nodes: Array<{
      tag: string;
      textContent: string;
      className: string;
      children: unknown[];
      scrollTop: number;
      scrollHeight: number;
      clientHeight: number;
      append: (...children: unknown[]) => void;
    }> = [];
    const kit = createControlUiKit({
      document: {
        getElementById: () => null,
        createElement: (tag) => {
          const node = {
            tag,
            textContent: "",
            className: "",
            children: [] as unknown[],
            scrollTop: 0,
            scrollHeight: 100,
            clientHeight: 50,
            append(...children: unknown[]) {
              node.children.push(...children);
            },
          };
          nodes.push(node);
          return node;
        },
      },
    });
    const transcript = {
      textContent: "old",
      scrollTop: 0,
      scrollHeight: 100,
      clientHeight: 50,
      children: [] as typeof nodes,
      append(...children: (typeof nodes)[number][]) {
        this.children.push(...children);
      },
    };
    kit.renderChatTranscript(
      transcript,
      [{ role: "tool", source: "browser", text: "one\ntwo", id: "1" }],
      false,
      new Intl.DateTimeFormat("en-US"),
    );
    assert.equal(transcript.children.length, 1);
    const disclosure = transcript.children[0]!.children[1] as (typeof nodes)[number];
    assert.equal(disclosure.tag, "details");
    assert.match(String((disclosure.children[0] as (typeof nodes)[number]).textContent), /2 lines/);
    assert.equal((disclosure.children[1] as (typeof nodes)[number]).textContent, "one\ntwo");
    assert.equal(transcript.scrollTop, transcript.scrollHeight);
  });

  it("renders Sessions pages and compares transcript entries without serialization", () => {
    const kit = createControlUiKit({
      document: {
        getElementById: () => null,
        createElement: (tag) => {
          const node = {
            tag,
            textContent: "",
            className: "",
            children: [] as unknown[],
            append(...children: unknown[]) {
              node.children.push(...children);
            },
          };
          return node;
        },
      },
    });
    const transcript = {
      textContent: "old",
      children: [] as Array<{ textContent: string; children: unknown[] }>,
      append(...children: Array<{ textContent: string; children: unknown[] }>) {
        this.children.push(...children);
      },
    };
    const page = {
      nextBefore: "before",
      entries: [{ id: "one", role: "assistant", source: "browser", text: "hello", timestamp: 10 }],
    };
    kit.renderSessionsTranscript(transcript, page, (value) => "time " + value);
    assert.equal(transcript.children.length, 1);
    const info = transcript.children[0]!.children[0] as { textContent: string };
    assert.match(info.textContent, /Assistant · Browser · time 10/);
    assert.equal(
      kit.sameTranscriptPage(page, structuredClone(page)),
      true,
      "an equivalent live page should not rebuild the DOM",
    );
    assert.equal(
      kit.sameTranscriptPage(page, {
        ...structuredClone(page),
        entries: [{ ...page.entries[0]!, text: "updated" }],
      }),
      false,
      "a changed streaming entry should render",
    );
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
    const chatStream = new FakeStream();
    const retryTimes: number[] = [];
    kit.openEventStream(
      chatStream,
      () => true,
      () => {},
      (listen) => {
        listen("session", (value) => {
          if (typeof value !== "number") throw new RangeError("Invalid retry time");
          retryTimes.push(value);
        });
      },
      { ignoreHandlerErrors: true },
    );
    assert.doesNotThrow(() => chatStream.emit("session", '"invalid"'));
    chatStream.emit("session", "123");
    assert.deepEqual(retryTimes, [123]);
    current = false;
    stream.emit("session", '{"key":"stale"}');
    assert.deepEqual(seen, [{ key: "a" }]);
  });
});
