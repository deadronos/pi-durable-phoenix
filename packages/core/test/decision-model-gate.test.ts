import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDecisionModel, type DecisionProvider, type DecisionRequest } from "@pi-phoenix/core";

/**
 * The confidence gate is the additive half of #135: #154's wrapper already falls back on *error*,
 * this makes *uncertainty* fail closed too. Kept provider-free here; the end-to-end fallback paths
 * (HTTP 500, deadline, garbage body, out-of-enum) live in
 * `packages/agent/test/decision-model-kev.test.ts` against a real `node:http` server.
 */

const request: DecisionRequest<"safe" | "needs_approval" | "deny"> = {
  task: "approval.triage",
  choices: ["safe", "needs_approval", "deny"],
  context: { command: "rm -rf /var/lib/postgresql" },
  fallback: "needs_approval",
};

function provider(reply: unknown): DecisionProvider {
  return { id: "fake", classify: async () => reply, probe: async () => true };
}

describe("decision confidence gate", () => {
  it("is off by default, so existing providers behave exactly as before", async () => {
    const model = createDecisionModel(provider({ choice: "safe", confidence: 0.01 }));
    const result = await model.decide(request);
    assert.equal(result.source, "model");
    assert.equal(result.choice, "safe");
    assert.equal(result.confidence, 0.01);
  });

  it("accepts an answer exactly at the threshold", async () => {
    const model = createDecisionModel(provider({ choice: "deny", confidence: 0.6 }), 1_500, 0.6);
    const result = await model.decide(request);
    assert.equal(result.source, "model");
    assert.equal(result.choice, "deny");
  });

  it("maps an unsure answer to the caller's fallback, keeping the confidence", async () => {
    const model = createDecisionModel(provider({ choice: "deny", confidence: 0.45 }), 1_500, 0.6);
    const result = await model.decide(request);
    assert.equal(result.source, "fallback");
    assert.equal(result.choice, "needs_approval", "a human decides, not the model");
    assert.equal(result.confidence, 0.45);
    assert.match(result.reason ?? "", /confidence 0\.45 below 0\.60/);
    assert.ok(result.latencyMs >= 0);
  });

  it("treats a missing confidence as unverifiable when a threshold is configured", async () => {
    const model = createDecisionModel(provider({ choice: "safe" }), 1_500, 0.6);
    const result = await model.decide(request);
    assert.equal(result.source, "fallback");
    assert.equal(result.choice, "needs_approval");
    assert.equal(result.confidence, undefined);
  });

  it("ignores an out-of-range confidence instead of trusting it", async () => {
    for (const confidence of [1.5, -0.2, Number.NaN, "0.9"]) {
      const model = createDecisionModel(provider({ choice: "safe", confidence }), 1_500, 0.6);
      const result = await model.decide(request);
      assert.equal(result.source, "fallback", `${String(confidence)} must not pass the gate`);
    }
  });

  it("still validates the choice before considering confidence", async () => {
    const model = createDecisionModel(
      provider({ choice: "approve", confidence: 0.99 }),
      1_500,
      0.6,
    );
    const result = await model.decide(request);
    assert.equal(result.source, "fallback");
    assert.equal(result.choice, "needs_approval");
  });
});
