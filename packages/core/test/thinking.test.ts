import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeThinking, resolveThinkingLevel } from "../src/thinking.ts";

describe("thinking level resolution", () => {
  it("keeps a supported level as-is", () => {
    const r = resolveThinkingLevel("high", ["off", "low", "medium", "high"]);
    assert.equal(r.effective, "high");
    assert.equal(r.clamped, false);
    assert.match(describeThinking(r), /^high \(model supports/);
  });

  it("clamps upward to the next supported level", () => {
    const r = resolveThinkingLevel("medium", ["off", "high"]);
    assert.equal(r.effective, "high");
    assert.equal(r.clamped, true);
  });

  it("clamps down when nothing stronger exists", () => {
    const r = resolveThinkingLevel("xhigh", ["off", "low", "medium"]);
    assert.equal(r.effective, "medium");
    assert.equal(r.clamped, true);
  });

  it("falls back to off for a non-reasoning model", () => {
    // pi-ai's getSupportedThinkingLevels() returns exactly ["off"] when model.reasoning is false.
    const r = resolveThinkingLevel("high", ["off"]);
    assert.equal(r.effective, "off");
    assert.equal(r.clamped, true);
    assert.match(describeThinking(r), /requested high/);
  });

  it("defaults to off when no level is configured", () => {
    const r = resolveThinkingLevel(undefined, ["off", "low"]);
    assert.equal(r.requested, "off");
    assert.equal(r.effective, "off");
    assert.equal(r.clamped, false);
  });

  it("tolerates an empty support list", () => {
    const r = resolveThinkingLevel("high", []);
    assert.equal(r.effective, "off");
    assert.equal(r.clamped, true);
  });
});
