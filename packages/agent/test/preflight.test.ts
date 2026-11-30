import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { bootstrapSlots } from "../../watchdog/src/bootstrap.ts";
import { runStagingPreflight } from "../src/tools/lifecycle.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

describe("Slot Preflight Regression (#16)", () => {
  it("passes tsc, oxlint, and oxfmt on a freshly seeded workspace slot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-preflight-test-"));
    try {
      const runtimeDir = join(dir, "runtime");
      bootstrapSlots({
        runtimeDir,
        repoRoot,
        installDeps: true,
      });

      const blueDir = join(runtimeDir, "slots", "blue");
      const result = await runStagingPreflight(blueDir);

      assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
      assert.deepEqual(
        result.checks.map((c) => [c.name, c.ok]),
        [
          ["tsc (TypeScript 7)", true],
          ["oxlint", true],
          ["oxfmt", true],
        ],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
