import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { applyToolPolicy, describeToolPolicy } from "../src/tools/index.ts";

function tool(name: string) {
  return defineTool({
    name,
    description: `${name} test tool`,
    parameters: obj({ value: str() }),
    execute: async () => ({ output: [{ type: "text" as const, text: "ok" }] }),
  });
}

const extension = defineExtension({
  name: "test-tools",
  tools: [tool("bash"), tool("subagent_spawn"), tool("cron_add"), tool("phoenix_status")],
});

describe("registry tool policy (#64)", () => {
  it("counts a nested call in the nested bucket, not the model bucket", () => {
    // Mirrors the beforeTool classification: `parent` is set only for a call a tool made.
    const counters = { calls: {} as Record<string, number>, nested: {} as Record<string, number> };
    const beforeTool = (call: { name: string; parent?: { taskId: number; callId: string } }) => {
      const bucket = call.parent === undefined ? counters.calls : counters.nested;
      bucket[call.name] = (bucket[call.name] ?? 0) + 1;
    };
    beforeTool({ name: "codemode" });
    beforeTool({ name: "read", parent: { taskId: 1, callId: "c1" } });
    beforeTool({ name: "read", parent: { taskId: 1, callId: "c2" } });
    assert.deepEqual(counters.calls, { codemode: 1 });
    assert.deepEqual(counters.nested, { read: 2 });
  });

  it("marks deferred tools without touching the originals", () => {
    const [applied] = applyToolPolicy([extension], { defer: ["subagent_*"] });
    assert.ok(applied?.tools);
    const byName = new Map(applied.tools.map((t) => [t.name, t]));
    assert.equal(byName.get("subagent_spawn")?.deferred, true);
    assert.equal(byName.get("bash")?.deferred, undefined);
    // The source extension is untouched: policies are applied per build, not in place.
    const original = extension.tools?.find((t) => t.name === "subagent_spawn");
    assert.equal(original?.deferred, undefined);
  });

  it("drops `without` tools entirely", () => {
    const [applied] = applyToolPolicy([extension], { without: ["cron_*"] });
    const names = applied?.tools?.map((t) => t.name) ?? [];
    assert.deepEqual(names, ["bash", "subagent_spawn", "phoenix_status"]);
  });

  it("reports the same classification it applies", () => {
    const policy = { defer: ["subagent_*"], without: ["cron_*"] };
    const exposure = describeToolPolicy([extension], policy);
    assert.deepEqual(exposure.offered, ["bash", "phoenix_status"]);
    assert.deepEqual(exposure.deferred, ["subagent_spawn"]);
    assert.deepEqual(exposure.removed, ["cron_add"]);
  });

  it("leaves extensions without tools alone", () => {
    const hooksOnly = defineExtension({ name: "hooks-only" });
    const [applied] = applyToolPolicy([hooksOnly], { defer: ["bash"] });
    assert.equal(applied?.tools, undefined);
    assert.equal(applied?.name, "hooks-only");
  });
});
