import assert from "node:assert/strict";
import type { ConversationId } from "@earendil-works/pi-durable";
import { describe, it } from "node:test";
import {
  isActiveSessionState,
  isTerminalSessionState,
  normalizeSessionPhase,
  normalizeSessionPhases,
  formatSessionKey,
  isSessionSlug,
  MAIN_SESSION_KEY,
  nextSessionKey,
  parseSessionKey,
  type SessionRecord,
  slugifySessionName,
} from "../src/session-contract.ts";

function record(key: string): SessionRecord {
  return {
    key,
    conversationId: 1 as ConversationId,
    parentKey: MAIN_SESSION_KEY,
    kind: "task",
    state: "idle",
    title: key,
    task: "noop",
    persona: "main",
    model: null,
    createdAt: 0,
    updatedAt: 0,
    lastSummary: null,
    lastError: null,
    budgetTokens: null,
    usdBudget: null,
    maxTurns: null,
    taskId: null,
    phase: null,
    lastCompactedAt: null,
    usedTokens: 0,
    costUsd: 0,
    costKnown: true,
    turns: 0,
  };
}

describe("session keys", () => {
  it("parses the openclaw-style agent:<agent>:<session> shape", () => {
    assert.deepEqual(parseSessionKey("agent:main:main"), { agent: "main", session: "main" });
    assert.deepEqual(parseSessionKey("agent:main:subagent-worker"), {
      agent: "main",
      session: "subagent-worker",
    });
    assert.equal(formatSessionKey("main", "main"), MAIN_SESSION_KEY);
  });

  it("rejects malformed keys", () => {
    for (const bad of [
      "",
      "main:main",
      "agent:main",
      "agent:main:",
      "AGENT:main:main",
      "agent:main:has space",
      "agent:main:-leading",
      "agent:main:UPPER",
      `agent:main:${"x".repeat(60)}`,
    ]) {
      assert.equal(parseSessionKey(bad), undefined, `should reject "${bad}"`);
    }
  });

  it("slugifies task text into a bounded key segment", () => {
    assert.equal(
      slugifySessionName("Deploy the staging slot to main"),
      "deploy-the-staging-slot-to-main",
    );
    assert.equal(slugifySessionName("   "), "task");
    assert.equal(slugifySessionName("!!!"), "task");
    const long = slugifySessionName("one two three four five six seven eight nine ten");
    assert.ok(isSessionSlug(long));
    assert.ok(long.length <= 40 && long.split("-").length <= 6);
  });

  it("dedupes keys with a numeric suffix", () => {
    const sessions: Record<string, SessionRecord> = {};
    const first = nextSessionKey(sessions, "main", "worker");
    assert.equal(first, "agent:main:subagent-worker");

    sessions[first] = record(first);
    const second = nextSessionKey(sessions, "main", "worker");
    assert.equal(second, "agent:main:subagent-worker-2");

    sessions[second] = record(second);
    assert.equal(nextSessionKey(sessions, "main", "worker"), "agent:main:subagent-worker-3");
  });
});

describe("session phase invariant (#52)", () => {
  const base = {
    key: "agent:main:subagent-x",
    conversationId: 1 as never,
    parentKey: "agent:main:main",
    kind: "task" as const,
    title: "x",
    task: "x",
    persona: "main",
    model: null,
    createdAt: 0,
    updatedAt: 0,
    lastSummary: null,
    lastError: null,
    budgetTokens: null,
    usdBudget: null,
    maxTurns: null,
    taskId: "1",
    lastCompactedAt: null,
    usedTokens: 0,
    costUsd: 0,
    costKnown: true,
    turns: 1,
  };

  it("clears a phase once the session settles", () => {
    for (const state of ["done", "failed", "archived"] as const) {
      const settled = { ...base, state, phase: "awaiting-run" as const };
      assert.equal(normalizeSessionPhase(settled), true);
      assert.equal(settled.phase, null);
      assert.equal(isTerminalSessionState(state), true);
    }
  });

  it("keeps a phase while the session is busy", () => {
    for (const state of ["running", "waiting"] as const) {
      const busy = { ...base, state, phase: "awaiting-run" as const };
      assert.equal(normalizeSessionPhase(busy), false);
      assert.equal(busy.phase, "awaiting-run");
      assert.equal(isActiveSessionState(state), true);
    }
  });

  it("clears a phase on an idle row and is a no-op when already null", () => {
    const idle = { ...base, state: "idle" as const, phase: "awaiting-run" as const };
    assert.equal(normalizeSessionPhase(idle), true);
    assert.equal(idle.phase, null);
    assert.equal(normalizeSessionPhase(idle), false);
  });

  it("repairs a whole store and reports only the rows it touched", () => {
    const sessions = {
      "agent:main:main": { ...base, key: "agent:main:main", state: "idle" as const, phase: null },
      "agent:main:subagent-a": { ...base, state: "done" as const, phase: "awaiting-run" as const },
      "agent:main:subagent-b": {
        ...base,
        state: "running" as const,
        phase: "awaiting-run" as const,
      },
    };
    const repaired = normalizeSessionPhases(sessions);
    assert.deepEqual(repaired, ["agent:main:subagent-a"]);
    assert.equal(sessions["agent:main:subagent-b"].phase, "awaiting-run");
    assert.equal(normalizeSessionPhases(sessions).length, 0);
  });
});
