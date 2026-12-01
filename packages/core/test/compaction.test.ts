import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeCompaction, resolveCompactionSettings } from "@pi-phoenix/core";

const base = {
  enabled: true,
  reserveTokens: 16_384,
  keepRecentTokens: 20_000,
  backgroundTokens: 32_768,
  maxContextTokens: 400_000,
};

describe("compaction cap (#104)", () => {
  it("puts the trigger at the cap instead of just under the provider window", () => {
    const resolved = resolveCompactionSettings(base, 1_000_000);
    assert.equal(resolved.triggerTokens, 400_000);
    assert.equal(resolved.settings.reserveTokens, 600_000);
    assert.equal(describeCompaction(resolved), "400k of 1M (reserve 600k)");
  });

  it("leaves a window smaller than the cap alone", () => {
    const resolved = resolveCompactionSettings(base, 200_000);
    assert.equal(resolved.triggerTokens, 200_000 - 16_384);
    assert.equal(resolved.settings.reserveTokens, 16_384);
  });

  it("never lowers an explicit, larger reserve", () => {
    const resolved = resolveCompactionSettings({ ...base, reserveTokens: 900_000 }, 1_000_000);
    assert.equal(resolved.settings.reserveTokens, 900_000, "an operator's larger reserve wins");
    assert.equal(resolved.triggerTokens, 100_000);
  });

  it("does nothing when the cap is unset, and keeps settings for an unknown model", () => {
    const uncapped = resolveCompactionSettings({ ...base, maxContextTokens: undefined }, 1_000_000);
    assert.equal(uncapped.triggerTokens, 1_000_000 - 16_384);

    const unknown = resolveCompactionSettings(base, 0);
    assert.equal(unknown.settings.reserveTokens, 16_384);
    assert.equal(unknown.triggerTokens, 0);
  });

  it("says 'off' when compaction is disabled", () => {
    assert.equal(
      describeCompaction(resolveCompactionSettings({ ...base, enabled: false }, 1_000_000)),
      "off",
    );
  });
});
