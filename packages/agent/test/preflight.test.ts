import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runStagingPreflight } from "../src/tools/lifecycle.ts";
import { createSlotFixture } from "./slot-fixture.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

describe("Slot Preflight Regression (#16)", () => {
  it("passes tsc, oxlint, and oxfmt on a freshly seeded workspace slot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-preflight-test-"));
    try {
      const blueDir = join(dir, "slots", "blue");
      // Local fixture, not the watchdog's bootstrap: a slot has no watchdog, and importing it here
      // is what made slot preflight fail on a copied test suite (#63).
      createSlotFixture(repoRoot, blueDir);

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

  it("keeps the slot test suite free of packages a slot does not contain", () => {
    // A slot has packages/{core,backups,memory,channel-telegram,agent} only. Any test importing another package's
    // source compiles in CI but breaks `pnpm -r typecheck` inside a slot, which is where preflight
    // runs (#63).
    const slotPackages = new Set(["core", "backups", "memory", "channel-telegram", "agent"]);
    // `../../src/...` from `test/fixtures/` stays inside this package; only a *package* that is
    // absent from a slot breaks the slot typecheck.
    const intraPackage = new Set(["src", "test"]);
    const offenders: string[] = [];
    for (const pkg of slotPackages) {
      const testDir = join(repoRoot, "packages", pkg, "test");
      let entries: string[] = [];
      try {
        entries = readdirSync(testDir, { recursive: true, encoding: "utf8" }).filter((e) =>
          e.endsWith(".ts"),
        );
      } catch {
        continue;
      }
      for (const entry of entries) {
        const source = readFileSync(join(testDir, entry), "utf8");
        // Relative escapes (../../watchdog/src/...) and workspace imports (@pi-phoenix/watchdog)
        // are the same failure: a package that does not exist inside a slot.
        for (const match of source.matchAll(/from "([^"]+)"/g)) {
          const target = match[1] ?? "";
          const relative = /^\.\.\/\.\.\/([^/]+)\//.exec(target)?.[1];
          const workspace = /^@pi-phoenix\/([^/"]+)/.exec(target)?.[1];
          const cross = relative ?? workspace;
          if (
            cross !== undefined &&
            !slotPackages.has(cross) &&
            !(relative !== undefined && intraPackage.has(cross))
          ) {
            offenders.push(`packages/${pkg}/test/${entry} -> ${target}`);
          }
        }
      }
    }
    assert.deepEqual(offenders, []);
  });
});
