import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compileBashPattern, resetBashPatternCacheForTests } from "../src/approvals.ts";

describe("bash approval patterns (#117)", () => {
  it("compiles each pattern once instead of once per command", () => {
    resetBashPatternCacheForTests();
    const first = compileBashPattern("\\brm\\s+-rf\\b");
    const second = compileBashPattern("\\brm\\s+-rf\\b");
    assert.ok(first !== undefined);
    assert.equal(first, second, "the same shape returns the same RegExp object");
    assert.equal(first.test("rm -rf /tmp/x"), true);
    assert.equal(first.test("RM -RF /tmp/x"), true, "matching stays case-insensitive");
  });

  it("reports an invalid pattern once instead of silently never matching", () => {
    resetBashPatternCacheForTests();
    const reported: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      reported.push(args.map(String).join(" "));
    };
    try {
      assert.equal(compileBashPattern("([unclosed"), undefined);
      assert.equal(compileBashPattern("([unclosed"), undefined);
    } finally {
      console.error = original;
    }
    assert.equal(reported.length, 1, "one report per pattern, not one per bash call");
    assert.match(reported[0] ?? "", /invalid approvals\.bashPatterns entry/);
    assert.match(reported[0] ?? "", /\(\s*\[unclosed/);
  });
});
