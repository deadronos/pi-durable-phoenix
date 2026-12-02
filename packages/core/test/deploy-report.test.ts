import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { formatDeployReport, type DeployReport, type TreeDiff } from "../src/deploy-report.ts";
import { writeRebuildRequest } from "../src/ipc.ts";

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

describe("writeRebuildRequest (#121)", () => {
  it("queues a request whose digest is the sha256 of the bytes the host will read", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-rebuild-"));
    try {
      const queued = writeRebuildRequest(dir, {
        ref: "main",
        reason: "ship watchdog fix",
        slot: "blue",
        generation: 7,
        now: 1_700_000_000_000,
      });
      assert.match(queued.request.id, /^rebuild-1700000000000-[a-f0-9]{8}$/);
      assert.equal(queued.request.approvedByOwner, true);
      assert.equal(queued.request.ref, "main");
      assert.equal(queued.request.requestedFromSlot, "blue");
      const bytes = readFileSync(queued.path);
      assert.equal(queued.digest, createHash("sha256").update(bytes).digest("hex"));
      // The host broker's --approve takes exactly this digest.
      assert.match(queued.digest, /^[a-f0-9]{64}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a ref the broker would reject", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-rebuild-"));
    try {
      for (const ref of ["main..evil", "-force", "a".repeat(81)]) {
        assert.throws(
          () => writeRebuildRequest(dir, { ref, slot: "blue", generation: 1 }),
          /Invalid git ref/,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
