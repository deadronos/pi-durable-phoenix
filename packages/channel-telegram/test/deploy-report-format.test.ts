import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatDeployReport } from "../src/commands/format-deploy-report.ts";
import type { DeployReport, TreeDiff } from "@pi-phoenix/core";

function diff(over: Partial<TreeDiff> = {}): TreeDiff {
  return { equal: true, checked: 12, modified: [], onlyA: [], onlyB: [], ...over };
}

function report(over: Partial<DeployReport> = {}): DeployReport {
  return {
    slot: "blue",
    generation: 7,
    stagingDir: "/app/runtime/slots/green",
    imageRoot: "/app",
    packagesCompared: ["core", "agent"],
    history: [],
    slotVsImage: diff(),
    imageVsOrigin: diff(),
    originMain: { ref: "origin/main", commit: "957455a0000000000000000000000000000000" },
    checkedAt: 0,
    warnings: [],
    ...over,
  };
}

describe("deploy report warnings (#121)", () => {
  it("renders every warning even when the drift checks look identical", () => {
    // Pre-#121 the warnings block only ran when slotVsImage was unequal or when the text
    // happened to contain "Could not resolve", so a skipped check looked clean.
    const text = formatDeployReport(
      report({
        warnings: [
          "No git metadata found (image tree and workspace clone); skipped image↔origin drift check.",
          "Origin ref is stale; fetched 3 days ago.",
        ],
      }),
    );
    assert.match(text, /2 warning\(s\):/);
    assert.match(text, /No git metadata found/);
    assert.match(text, /Origin ref is stale/);
  });

  it("prints nothing extra when there are no warnings", () => {
    assert.doesNotMatch(formatDeployReport(report()), /warning\(s\):/);
  });

  it("flags a tree scan that hit the 4,000-file cap", () => {
    const text = formatDeployReport(
      report({
        slotVsImage: diff({ equal: false, modified: ["a.ts"], truncated: true }),
        warnings: ["Tree scan truncated."],
      }),
    );
    assert.match(text, /tree scan capped at 4000 files/);
    assert.match(text, /Tree scan truncated/);
  });

  it("flags a capped scan even when the visible subset compares equal", () => {
    const text = formatDeployReport(report({ slotVsImage: diff({ truncated: true }) }));
    assert.match(text, /identical \(12 files · scan capped at 4000\)/);
  });
});
