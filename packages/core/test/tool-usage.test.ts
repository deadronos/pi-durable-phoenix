import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeToolUsage, summarizeToolUsage, type ToolUsageState } from "../src/tool-usage.ts";

describe("tool usage counters (#66)", () => {
  it("separates model-issued calls from nested ones", () => {
    const state: ToolUsageState = {
      calls: { bash: 40, codemode: 3, read: 10 },
      nested: { bash: 9, read: 3 },
      updatedAt: 1,
    };
    const summary = summarizeToolUsage(state);
    assert.equal(summary.total, 53);
    assert.equal(summary.nestedTotal, 12);
    assert.deepEqual(summary.codemode, { calls: 3, nested: 0 });
    assert.equal(describeToolUsage(summary), "Tool calls: 53 (code mode 3 → 12 nested)");
  });

  it("distinguishes fan-out from a one-tool wrapper", () => {
    // Fan-out: one codemode call, many nested calls.
    const fanOut = summarizeToolUsage({
      calls: { codemode: 1 },
      nested: { read: 200 },
      updatedAt: 1,
    });
    assert.equal(fanOut.codemode.calls, 1);
    assert.equal(fanOut.nestedTotal, 200);
    // Wrapper: the script only shells out — same call count, no fan-out.
    const wrapper = summarizeToolUsage({
      calls: { codemode: 3 },
      nested: { bash: 3 },
      updatedAt: 1,
    });
    assert.equal(wrapper.codemode.calls, 3);
    assert.equal(wrapper.nestedTotal, 3);
  });

  it("reports nothing before any call is counted", () => {
    assert.equal(describeToolUsage(summarizeToolUsage(undefined)), null);
    assert.equal(
      describeToolUsage(summarizeToolUsage({ calls: {}, nested: {}, updatedAt: 0 })),
      null,
    );
  });

  it("omits the code-mode clause when code mode was never called", () => {
    const summary = summarizeToolUsage({ calls: { bash: 7 }, nested: {}, updatedAt: 1 });
    assert.equal(describeToolUsage(summary), "Tool calls: 7");
  });
});
