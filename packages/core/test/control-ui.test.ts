import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  deriveSessionTitle,
  isControlUiSessionKey,
  normalizeControlUiActionRequest,
  normalizeControlUiPromptRequest,
  normalizeControlUiTranscriptRequest as normalize,
} from "../src/control-ui.ts";
import { nextSessionKey } from "../src/sessions.ts";

describe("Control UI transcript requests", () => {
  it("defaults and clamps the number of entries to 1–50", () => {
    assert.deepEqual(normalize(), { limit: 50, before: undefined });
    assert.deepEqual(normalize({ limit: 10_000 }), { limit: 50, before: undefined });
    assert.deepEqual(normalize({ limit: -3 }), { limit: 1, before: undefined });
    assert.deepEqual(normalize({ limit: 2.9 }), { limit: 2, before: undefined });
    assert.deepEqual(normalize({ limit: Number.NaN }), { limit: 50, before: undefined });
  });

  it("accepts only positive safe integer cursors in canonical decimal form", () => {
    assert.deepEqual(normalize({ limit: 5, before: "16" }), { limit: 5, before: "16" });
    for (const before of ["", "09", "1.5", "0", "9007199254740992", "../9", 9]) {
      assert.equal(normalize({ before }).before, undefined);
    }
    assert.deepEqual(normalize(null), { limit: 50, before: undefined });
  });
});

it("accepts long stored subagent keys but rejects route delimiters", () => {
  const subagent = nextSessionKey({}, "main", "a".repeat(48));
  assert.equal(isControlUiSessionKey(subagent), true);
  assert.equal(isControlUiSessionKey(`${subagent}-999`), true);
  assert.equal(isControlUiSessionKey("agent:main:main"), true);
  for (const key of ["12", " agent:main:main", "agent:main:../main", "agent:main:other%2Fmain"]) {
    assert.equal(isControlUiSessionKey(key), false);
  }
});

describe("Control UI chat contract", () => {
  it("derives deterministic bounded session titles", () => {
    const prompt = `Investigate ${"deploy failure ".repeat(10)}`;
    const title = deriveSessionTitle(prompt);
    assert.equal(title.length, 80);
    assert.equal(title.endsWith("…"), true);
    assert.equal(deriveSessionTitle(prompt), title);
    assert.equal(deriveSessionTitle("  Fix   the\nflaky test  "), "Fix the flaky test");
    assert.equal(deriveSessionTitle("   "), "New chat");
  });

  it("accepts only owner-safe prompt requests", () => {
    assert.deepEqual(
      normalizeControlUiPromptRequest("agent:main:main", {
        requestId: "web:1",
        text: "Deploy the staging slot",
      }),
      {
        sessionKey: "agent:main:main",
        requestId: "web:1",
        text: "Deploy the staging slot",
        mode: "followUp",
      },
    );
    assert.equal(
      normalizeControlUiPromptRequest("agent:main:main", {
        requestId: "web:1",
        text: "stop",
        mode: "steer",
      })?.mode,
      "steer",
    );
    for (const value of [
      { requestId: "", text: "x" },
      { requestId: "has space", text: "x" },
      { requestId: "web:1", text: "   " },
      { requestId: "web:1", text: "x", mode: "reject" },
    ]) {
      assert.equal(normalizeControlUiPromptRequest("agent:main:main", value), undefined);
    }
    assert.equal(
      normalizeControlUiPromptRequest("agent:main:../main", { requestId: "web:1", text: "x" }),
      undefined,
    );
  });

  it("keeps rejection out of browser action requests", () => {
    assert.deepEqual(normalizeControlUiActionRequest({ action: "abort" }, "web:1"), {
      action: "abort",
    });
    assert.deepEqual(
      normalizeControlUiActionRequest({ action: "approve", allow: true, actor: "owner" }, "ap:1"),
      {
        action: "approve",
        requestId: "ap:1",
        allow: true,
        actor: "owner",
      },
    );
    assert.deepEqual(normalizeControlUiActionRequest({ allow: true, actor: "owner" }, "ap:1"), {
      action: "approve",
      requestId: "ap:1",
      allow: true,
      actor: "owner",
    });
    assert.equal(normalizeControlUiActionRequest({ allow: true }, "ap:1"), undefined);
    assert.equal(
      normalizeControlUiActionRequest({ action: "approve", allow: true, actor: "owner" }),
      undefined,
    );
    assert.equal(normalizeControlUiActionRequest({ action: "reject" }, "ap:1"), undefined);
  });
});
