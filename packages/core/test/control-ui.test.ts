import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  isControlUiSessionKey,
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
