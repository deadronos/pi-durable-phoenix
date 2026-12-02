import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  canonicalJson,
  DEFAULT_LOOP_GUARD,
  describeLoopGuard,
  LoopGuard,
  LoopGuardSet,
  resolveLoopGuardConfig,
  toolCallSignature,
} from "../src/loop-guard.ts";

describe("loop guard (#70)", () => {
  it("canonicalises argument order so reordered keys match", () => {
    const a = toolCallSignature("bash", { command: "ls", timeout: 5 });
    const b = toolCallSignature("bash", { timeout: 5, command: "ls" });
    assert.equal(a, b);
    assert.notEqual(a, toolCallSignature("bash", { command: "ls", timeout: 6 }));
    assert.equal(canonicalJson({ b: 1, a: [3, { d: 4, c: 5 }] }), '{"a":[3,{"c":5,"d":4}],"b":1}');
  });

  it("nudges at softAfter and blocks at hardAfter", () => {
    const guard = new LoopGuard({ softAfter: 3, hardAfter: 6, ignore: [] });
    const calls: string[] = [];
    for (let index = 1; index <= 5; index += 1) {
      const verdict = guard.begin("phoenix_sessions", {});
      assert.equal(verdict.action, "allow");
      const settled = guard.settle("phoenix_sessions", {}, "unchanged output");
      calls.push(settled.nudge === null ? "quiet" : `nudge#${String(settled.count)}`);
    }
    assert.deepEqual(calls, ["quiet", "quiet", "nudge#3", "nudge#4", "nudge#5"]);
    const sixth = guard.begin("phoenix_sessions", {});
    assert.equal(sixth.action, "block");
    assert.match(sixth.action === "block" ? sixth.reason : "", /loop guard/i);
    assert.deepEqual(guard.stats(), { soft: 3, hard: 1 });
    assert.equal(describeLoopGuard(guard.stats()), "loop guard: 3 nudge(s), 1 block(s)");
  });

  it("resets when the output changes, so polling is not a loop", () => {
    const guard = new LoopGuard(DEFAULT_LOOP_GUARD);
    for (let index = 0; index < 8; index += 1) {
      guard.begin("bash", { command: "date" });
      const settled = guard.settle("bash", { command: "date" }, `time-${String(index)}`);
      assert.equal(settled.nudge, null, "a poll with changing output must never nudge");
      assert.equal(settled.count, 1);
    }
    assert.deepEqual(guard.stats(), { soft: 0, hard: 0 });
  });

  it("starts a new run for a different call and does not carry counts across", () => {
    const guard = new LoopGuard(DEFAULT_LOOP_GUARD);
    guard.begin("read", { path: "a" });
    guard.settle("read", { path: "a" }, "same");
    guard.begin("read", { path: "a" });
    guard.settle("read", { path: "a" }, "same");
    assert.equal(guard.runLength(), 2);
    guard.begin("read", { path: "b" });
    guard.settle("read", { path: "b" }, "same");
    assert.equal(guard.runLength(), 1);
    assert.equal(guard.begin("read", { path: "b" }).action, "allow");
  });

  it("honours the ignore list, including prefix patterns", () => {
    const guard = new LoopGuard({ softAfter: 2, hardAfter: 3, ignore: ["wait", "sleep_*"] });
    for (let index = 0; index < 10; index += 1) {
      assert.equal(guard.begin("wait", { ms: 100 }).action, "allow");
      assert.equal(guard.settle("wait", { ms: 100 }, "same").nudge, null);
      assert.equal(guard.begin("sleep_tick", { ms: 1 }).action, "allow");
    }
    assert.deepEqual(guard.stats(), { soft: 0, hard: 0 });
  });

  it("normalises configuration: floors at 2 and never lets hard < soft", () => {
    assert.deepEqual(resolveLoopGuardConfig(undefined), DEFAULT_LOOP_GUARD);
    assert.deepEqual(resolveLoopGuardConfig({ softAfter: 1, hardAfter: 1 }), {
      softAfter: 2,
      hardAfter: 2,
      ignore: [],
    });
    assert.deepEqual(resolveLoopGuardConfig({ softAfter: 5, hardAfter: 3 }), {
      softAfter: 5,
      hardAfter: 5,
      ignore: [],
    });
  });

  // #113: one process serves many conversations; the run state must not be shared by them.
  it("keeps two conversations' identical calls apart", () => {
    const guards = new LoopGuardSet({ softAfter: 3, hardAfter: 6, ignore: [] });
    // Three identical calls, but two from one conversation and one from another: neither is a loop.
    for (let index = 0; index < 2; index += 1) {
      assert.equal(
        guards.begin("conv-a", "read", { path: "/tmp/x" }).action,
        "allow",
        `call ${String(index)} of conversation a is below the soft threshold`,
      );
      guards.settle("conv-a", "read", { path: "/tmp/x" }, "same");
    }
    const other = guards.begin("conv-b", "read", { path: "/tmp/x" });
    assert.deepEqual(other, { action: "allow", count: 1 }, "the second conversation starts at 1");
    assert.deepEqual(
      guards.settle("conv-b", "read", { path: "/tmp/x" }, "same"),
      { count: 1, nudge: null },
      "no nudge: conversation b has seen this call once",
    );
    assert.deepEqual(guards.stats(), { soft: 0, hard: 0 });
    assert.equal(guards.runLength("conv-a"), 2);
    assert.equal(guards.runLength("conv-b"), 1);

    // A genuine loop in one conversation still fires, and only for that one.
    for (let index = 0; index < 4; index += 1) {
      guards.begin("conv-a", "read", { path: "/tmp/x" });
      guards.settle("conv-a", "read", { path: "/tmp/x" }, "same");
    }
    const blocked = guards.begin("conv-a", "read", { path: "/tmp/x" });
    assert.equal(blocked.action, "block");
    assert.equal(guards.begin("conv-b", "read", { path: "/tmp/x" }).action, "allow");
    assert.ok(guards.stats().hard >= 1);
  });

  it("keeps the trigger totals across a config reload", () => {
    const guards = new LoopGuardSet({ softAfter: 2, hardAfter: 3, ignore: [] });
    guards.begin("conv-a", "bash", { command: "ls" });
    guards.settle("conv-a", "bash", { command: "ls" }, "same");
    guards.begin("conv-a", "bash", { command: "ls" });
    guards.settle("conv-a", "bash", { command: "ls" }, "same");
    assert.deepEqual(guards.stats(), { soft: 1, hard: 0 });
    assert.equal(guards.runLength("conv-a"), 2, "the run in progress survives the reload");

    // A config edit used to recreate the guard and wipe both. It now only moves the thresholds.
    guards.configure({ softAfter: 4, hardAfter: 8, ignore: [] });
    assert.deepEqual(guards.stats(), { soft: 1, hard: 0 });
    assert.equal(guards.runLength("conv-a"), 2);
    assert.equal(
      guards.settle("conv-a", "bash", { command: "ls" }, "same").nudge,
      null,
      "the new softAfter (4) applies to the same run",
    );
  });

  it("bounds the number of tracked conversations, evicting the least recently used", () => {
    const guards = new LoopGuardSet(DEFAULT_LOOP_GUARD, { maxConversations: 2 });
    guards.begin("a", "read", {});
    guards.begin("b", "read", {});
    guards.begin("a", "read", {}); // a is now the most recently used
    guards.begin("c", "read", {}); // evicts b, not a
    assert.equal(guards.size(), 2);
    assert.equal(guards.runLength("a"), 2, "the recently used conversation keeps its run");
    assert.equal(guards.runLength("b"), 0, "the stalest conversation was dropped");
    assert.equal(guards.runLength("c"), 1);
  });
});
