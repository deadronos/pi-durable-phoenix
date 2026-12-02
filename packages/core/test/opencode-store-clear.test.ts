import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fingerprintOpenCodeKey, removeKeyEntries } from "../src/opencode-credentials.ts";

const STORE_KEY = "oc_store_0123456789abcdefghij";
const PI_KEY = "oc_pi_0123456789abcdefghijkl";

/**
 * The write side of the store (#140 P1-1): a clear has to remove the entry the *resolver* honours,
 * which is not always the one the dashboard writes.
 */
describe("OpenCode store clear (#140 P1-1)", () => {
  it("removes every entry it can read and leaves the rest of the file alone (#140 P1-1)", () => {
    const parsed = {
      "opencode-go": { type: "api", key: STORE_KEY },
      opencode: { type: "api", apiKey: PI_KEY },
      "github-copilot": { type: "api", key: "gh_test_0123456789" },
    };

    const { store, removed } = removeKeyEntries(parsed);

    assert.deepEqual(store, { "github-copilot": { type: "api", key: "gh_test_0123456789" } });
    assert.deepEqual(removed, [
      { entryKey: "opencode-go", fingerprint: fingerprintOpenCodeKey(STORE_KEY) },
      { entryKey: "opencode", fingerprint: fingerprintOpenCodeKey(PI_KEY) },
    ]);
    // The original object is untouched: the caller decides what to write.
    assert.equal(Object.hasOwn(parsed, "opencode"), true);
  });

  it("removes an entry that holds no readable value, and reports no fingerprint", () => {
    const { store, removed } = removeKeyEntries({ opencode: {}, "opencode-go": undefined });
    assert.deepEqual(store, {});
    assert.deepEqual(removed, [
      { entryKey: "opencode-go", fingerprint: null },
      { entryKey: "opencode", fingerprint: null },
    ]);
  });
});
