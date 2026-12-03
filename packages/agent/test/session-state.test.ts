import assert from "node:assert/strict";
import type { ConversationId } from "@earendil-works/pi-durable";
import { MAIN_SESSION_KEY, type SessionRecord } from "@pi-phoenix/core";
import { describe, it } from "node:test";
import { decideLease, planSessionPrune } from "../src/sessions/state.ts";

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
