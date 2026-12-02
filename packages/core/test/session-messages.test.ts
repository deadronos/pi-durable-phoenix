import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  capReplyWait,
  checkMessageGate,
  estimateMessageTokens,
  hopCountFor,
  inboxMessages,
  MAX_MESSAGE_CHARS,
  MAX_MESSAGE_HOPS,
  MAX_MESSAGES_PER_SESSION,
  MAX_MESSAGE_TOKENS_PER_SESSION,
  MAX_REPLY_WAIT_MS,
  resolveMessageTarget,
  type SessionMessage,
} from "../src/session-messages.ts";

function message(over: Partial<SessionMessage> = {}): SessionMessage {
  return {
    id: "agent:main:subagent-a:1",
    from: "agent:main:subagent-a",
    to: "agent:main:main",
    body: "hello",
    hops: 1,
    createdAt: 1_000,
    deliveredAt: 1_000,
    readAt: null,
    ...over,
  };
}

describe("Inter-session messaging guardrails (#128)", () => {
  it("refuses a message past the hop limit, which is how a reply loop stops", () => {
    const verdict = checkMessageGate({
      body: "ping",
      hops: MAX_MESSAGE_HOPS + 1,
      sent: 0,
      tokens: 0,
    });
    assert.equal(verdict.ok, false);
    assert.match(verdict.ok ? "" : verdict.reason, /Hop limit reached \(4\/3\)/);
    assert.equal(
      checkMessageGate({ body: "ping", hops: MAX_MESSAGE_HOPS, sent: 0, tokens: 0 }).ok,
      true,
    );
  });

  it("refuses a message past the per-session count or token budget", () => {
    const byCount = checkMessageGate({
      body: "ping",
      hops: 1,
      sent: MAX_MESSAGES_PER_SESSION,
      tokens: 0,
    });
    assert.equal(byCount.ok, false);
    assert.match(
      byCount.ok ? "" : byCount.reason,
      new RegExp(`/${String(MAX_MESSAGES_PER_SESSION)} sent`),
    );

    const byTokens = checkMessageGate({
      body: "x".repeat(400),
      hops: 1,
      sent: 0,
      tokens: MAX_MESSAGE_TOKENS_PER_SESSION,
    });
    assert.equal(byTokens.ok, false);
    assert.match(byTokens.ok ? "" : byTokens.reason, /token budget exhausted/);
  });

  it("bounds one message, refuses an empty one and reports the estimate it charged", () => {
    assert.equal(estimateMessageTokens("abcd"), 1);
    assert.equal(estimateMessageTokens("x".repeat(400)), 100);
    const tooLong = checkMessageGate({
      body: "x".repeat(MAX_MESSAGE_CHARS + 1),
      hops: 1,
      sent: 0,
      tokens: 0,
    });
    assert.equal(tooLong.ok, false);
    assert.match(tooLong.ok ? "" : tooLong.reason, /chars; the limit is 4000/);
    assert.equal(checkMessageGate({ body: "   ", hops: 1, sent: 0, tokens: 0 }).ok, false);
    const ok = checkMessageGate({ body: "hello", hops: 1, sent: 0, tokens: 0 });
    assert.equal(ok.ok ? ok.tokens : -1, 2);
  });

  it("caps the reply wait so no caller can block forever", () => {
    assert.equal(capReplyWait(undefined), 0);
    assert.equal(capReplyWait(0), 0);
    assert.equal(capReplyWait(-5), 0);
    assert.equal(capReplyWait(5_000), 5_000);
    assert.equal(capReplyWait(10 * 60_000), MAX_REPLY_WAIT_MS);
  });

  it("resolves parent, main and siblings, and refuses a self-address", () => {
    const known = new Set([
      "agent:main:main",
      "agent:main:subagent-a",
      "agent:main:subagent-b",
      "agent:main:orphan",
    ]);
    const sender = { key: "agent:main:subagent-a", parentKey: "agent:main:main" };
    assert.deepEqual(resolveMessageTarget("parent", sender, known, "agent:main:main"), {
      ok: true,
      key: "agent:main:main",
    });
    assert.deepEqual(resolveMessageTarget("main", sender, known, "agent:main:main"), {
      ok: true,
      key: "agent:main:main",
    });
    assert.deepEqual(
      resolveMessageTarget("agent:main:subagent-b", sender, known, "agent:main:main"),
      {
        ok: true,
        key: "agent:main:subagent-b",
      },
    );
    assert.equal(
      resolveMessageTarget("agent:main:subagent-a", sender, known, "agent:main:main").ok,
      false,
    );
    assert.equal(
      resolveMessageTarget("agent:main:ghost", sender, known, "agent:main:main").ok,
      false,
    );
    // A parentless session addresses main, not itself.
    assert.deepEqual(
      resolveMessageTarget(
        "parent",
        { key: "agent:main:orphan", parentKey: null },
        known,
        "agent:main:main",
      ),
      { ok: true, key: "agent:main:main" },
    );
  });

  it("counts hops from the newest message a session received", () => {
    const messages = {
      a: message({ id: "a", to: "agent:main:subagent-b", createdAt: 10, hops: 1 }),
      b: message({ id: "b", to: "agent:main:subagent-b", createdAt: 20, hops: 2 }),
    };
    assert.equal(hopCountFor(messages, "agent:main:subagent-b"), 3);
    assert.equal(hopCountFor(messages, "agent:main:subagent-a"), 1);
  });

  it("reads an inbox oldest first, unread by default", () => {
    const messages = {
      a: message({ id: "a", to: "agent:main:subagent-b", createdAt: 20 }),
      b: message({ id: "b", to: "agent:main:subagent-b", createdAt: 10, readAt: 15 }),
      c: message({ id: "c", to: "agent:main:main", createdAt: 30 }),
    };
    assert.deepEqual(
      inboxMessages(messages, "agent:main:subagent-b").map((entry) => entry.id),
      ["a"],
    );
    assert.deepEqual(
      inboxMessages(messages, "agent:main:subagent-b", 0).map((entry) => entry.id),
      ["b", "a"],
    );
  });
});
