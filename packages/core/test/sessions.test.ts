import assert from "node:assert/strict";
import type { ConversationId } from "@earendil-works/pi-durable";
import { describe, it } from "node:test";
import {
  decideLease,
  isActiveSessionState,
  isTerminalSessionState,
  normalizeSessionPhase,
  normalizeSessionPhases,
  planSessionPrune,
  formatSessionKey,
  isSessionSlug,
  MAIN_SESSION_KEY,
  nextSessionKey,
  parseSessionKey,
  type SessionRecord,
  slugifySessionName,
} from "../src/sessions.ts";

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

// Hoisted out of `describe("retention plan")`: it captures nothing, and defining it per describe
// made oxlint's `unicorn/consistent-function-scoping` warn (§#123 criterion 1).
function session(key: string, over: Partial<SessionRecord> = {}): SessionRecord {
  return { ...record(key), ...over };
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

describe("staging lease", () => {
  it("grants one holder, refuses others until expiry", () => {
    const empty = { holder: null, acquiredAt: 0, expiresAt: 0, renewedAt: 0 };
    assert.deepEqual(decideLease(empty, "agent:main:subagent-a", 1_000), { ok: true });

    const held = {
      holder: "agent:main:subagent-a",
      acquiredAt: 1_000,
      expiresAt: 5_000,
      renewedAt: 1_000,
    };
    assert.deepEqual(decideLease(held, "agent:main:subagent-b", 2_000), {
      ok: false,
      holder: "agent:main:subagent-a",
      expiresAt: 5_000,
    });
    // the holder may renew
    assert.deepEqual(decideLease(held, "agent:main:subagent-a", 2_000), { ok: true });
    // an expired lease is free again
    assert.deepEqual(decideLease(held, "agent:main:subagent-b", 6_000), { ok: true });
  });
});

describe("retention plan", () => {
  const day = 86_400_000;
  const now = 1_000 * day;

  it("archives by age, deletes archived by age, and never touches protected sessions", () => {
    const sessions: Record<string, SessionRecord> = {
      "agent:main:main": session("agent:main:main", {
        kind: "main",
        updatedAt: now - 400 * day,
      }),
      "agent:main:subagent-worker": session("agent:main:subagent-worker", {
        kind: "worker",
        updatedAt: now - 400 * day,
      }),
      "agent:main:subagent-old": session("agent:main:subagent-old", { updatedAt: now - 20 * day }),
      "agent:main:subagent-archived-old": session("agent:main:subagent-archived-old", {
        state: "archived",
        updatedAt: now - 100 * day,
      }),
      "agent:main:subagent-running": session("agent:main:subagent-running", {
        state: "running",
        updatedAt: now - 400 * day,
      }),
      "agent:main:subagent-fresh": session("agent:main:subagent-fresh", { updatedAt: now - day }),
    };

    const plan = planSessionPrune(sessions, now, {
      archiveAfterDays: 14,
      deleteAfterDays: 90,
      maxSessions: 100,
      keep: ["agent:main:main", "agent:main:subagent-worker"],
    });

    assert.deepEqual(plan.archive, ["agent:main:subagent-old"]);
    assert.deepEqual(plan.delete, ["agent:main:subagent-archived-old"]);
    for (const kept of [
      "agent:main:main",
      "agent:main:subagent-worker",
      "agent:main:subagent-running",
    ]) {
      assert.ok(plan.protected.includes(kept), `${kept} should be protected`);
    }
    // A recent session is simply not a candidate yet.
    assert.ok(!plan.archive.includes("agent:main:subagent-fresh"));
    assert.ok(!plan.delete.includes("agent:main:subagent-fresh"));
  });

  it("enforces the size gate by archiving the oldest survivors first", () => {
    const sessions: Record<string, SessionRecord> = {};
    for (let i = 0; i < 5; i += 1) {
      sessions[`agent:main:subagent-s${String(i)}`] = session(`agent:main:subagent-s${String(i)}`, {
        updatedAt: now - i * day,
      });
    }
    const plan = planSessionPrune(sessions, now, {
      archiveAfterDays: 365,
      deleteAfterDays: 365,
      maxSessions: 3,
      keep: [],
    });
    assert.equal(plan.archive.length, 2);
    assert.ok(plan.archive.includes("agent:main:subagent-s3"));
    assert.ok(plan.archive.includes("agent:main:subagent-s4"));
  });

  it("honours glob keep patterns", () => {
    const sessions = {
      "agent:main:subagent-keepme": session("agent:main:subagent-keepme", {
        updatedAt: now - 400 * day,
      }),
      "agent:main:subagent-dropme": session("agent:main:subagent-dropme", {
        updatedAt: now - 400 * day,
      }),
    };
    const plan = planSessionPrune(sessions, now, {
      archiveAfterDays: 1,
      deleteAfterDays: 3650,
      maxSessions: 100,
      keep: ["agent:main:subagent-keep*"],
    });
    assert.deepEqual(plan.archive, ["agent:main:subagent-dropme"]);
    assert.ok(plan.protected.includes("agent:main:subagent-keepme"));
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
