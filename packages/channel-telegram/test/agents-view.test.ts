import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_SESSION_SUPERVISOR } from "@pi-phoenix/core";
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

describe("/agents liveness (#126)", () => {
  it("shows last activity and how many nudges went out", () => {
    const now = 10_000_000;
    const [block] = formatSessionBlocks(
      [
        session({
          state: "running",
          phase: "awaiting-run",
          lastActivityAt: now - 6 * 60_000,
          inFlightTools: 0,
          nudges: 1,
        }),
      ],
      now,
    );
    assert.ok(block !== undefined);
    assert.match(block, /last activity 6m ago/);
    assert.match(block, /nudge 1\/2/);
    assert.doesNotMatch(block, /wedged/, "6 minutes idle is a nudge, not a wedge");
  });

  it("marks a session the supervisor is about to reclaim", () => {
    const now = 10_000_000;
    const [block] = formatSessionBlocks(
      [session({ state: "running", lastActivityAt: now - 18 * 60_000, nudges: 2 })],
      now,
    );
    assert.ok(block !== undefined);
    assert.match(block, /last activity 18m ago/);
    assert.match(block, /nudge 2\/2/);
    assert.match(block, /wedged/);
  });

  it("renders the configured nudge cap and never badges an interactive session", () => {
    const now = 10_000_000;
    const supervisor = { ...DEFAULT_SESSION_SUPERVISOR, minNudges: 3 };
    const [block] = formatSessionBlocks(
      [session({ state: "running", lastActivityAt: now - 30 * 60_000, nudges: 3 })],
      now,
      supervisor,
    );
    assert.ok(block !== undefined);
    assert.match(block, /nudge 3\/3/, "the cap comes from config, not a hardcoded 2");

    // `main` is `running` whenever the owner is talking to it; it has no report channel to reclaim
    // into, so the badge must never fire for it (#126 review P2: a permanently wrong surface).
    const [main] = formatSessionBlocks(
      [session({ kind: "main", state: "running", lastActivityAt: now - 60 * 60_000 })],
      now,
      supervisor,
    );
    assert.doesNotMatch(main ?? "", /wedged/);

    // Nor while a run is live: the hooks only fire at a stream's edges.
    const [live] = formatSessionBlocks(
      [session({ state: "running", lastActivityAt: now - 60 * 60_000, liveRun: true })],
      now,
      supervisor,
    );
    assert.doesNotMatch(live ?? "", /wedged/);
  });

  it("never calls a long tool call wedged", () => {
    const now = 10_000_000;
    const [block] = formatSessionBlocks(
      [
        session({
          state: "running",
          lastActivityAt: now - 90 * 60_000,
          inFlightTools: 1,
        }),
      ],
      now,
    );
    assert.ok(block !== undefined);
    assert.match(block, /1 tool\(s\) in flight/);
    assert.doesNotMatch(block, /wedged/);
  });
});
