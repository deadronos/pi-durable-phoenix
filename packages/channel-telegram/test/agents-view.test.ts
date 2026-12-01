import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatSessionBlocks, type SessionSummaryPayload } from "../src/telegram.ts";

function session(over: Partial<SessionSummaryPayload> = {}): SessionSummaryPayload {
  return {
    key: "agent:main:subagent-review",
    state: "done",
    phase: null,
    kind: "task",
    title: "review",
    model: { provider: "p", modelId: "m" },
    updatedAt: 0,
    lastSummary: null,
    lastError: null,
    ...over,
  };
}

describe("/agents view (#101)", () => {
  it("shows what a worker actually did, not just that it exists", () => {
    const [block] = formatSessionBlocks(
      [session({ turns: 2, usedTokens: 12_345, costUsd: 0.42, updatedAt: 0 })],
      6 * 60_000,
    );
    assert.ok(block !== undefined);
    assert.match(block, /2 turn\(s\)/);
    assert.match(block, /12\.3k tok/);
    assert.match(block, /\$0\.420/);
    assert.match(block, /6m ago/);
  });

  it("makes a read-only worker visible, since that is why it runs in parallel", () => {
    const [block] = formatSessionBlocks([session({ readOnly: true })]);
    assert.ok(block !== undefined);
    assert.match(block, /task · read-only/);
  });

  it("distinguishes a failure from a parked worker", () => {
    const [failed] = formatSessionBlocks([
      session({ state: "failed", lastError: "Settle failed: harness closed", turns: 1 }),
    ]);
    assert.ok(failed !== undefined);
    assert.match(failed, /failed/);
    assert.match(failed, /Settle failed/);

    const [parked] = formatSessionBlocks([session({ state: "running", phase: "awaiting-run" })]);
    assert.ok(parked !== undefined);
    assert.match(parked, /parked at turn boundary/);
    assert.doesNotMatch(parked, /turn\(s\)/, "no accounting means no claim of work");
  });

  it("caps a long error so one session cannot fill the message", () => {
    const [block] = formatSessionBlocks([session({ lastError: "x".repeat(400) })]);
    assert.ok(block !== undefined);
    const detail = block.split("\n").at(-1) ?? "";
    assert.equal(detail.trim().length, 140);
  });
});
