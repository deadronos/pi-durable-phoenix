import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { bootstrapSlots, isSlotSeeded, SLOT_SEEDED_MARKER } from "../src/bootstrap.ts";
import { isAllowedHost } from "../src/dashboard.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

describe("Watchdog Bootstrap & Host Allowlist Hardening (#12)", () => {
  it("atomically seeds blue and green slots with .seeded markers and recovers partial dirs", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-bootstrap-test-"));
    try {
      const runtimeDir = join(dir, "runtime");
      const blueDir = join(runtimeDir, "slots", "blue");
      const greenDir = join(runtimeDir, "slots", "green");

      // Simulate a half-seeded broken slot directory without .seeded marker
      mkdirSync(blueDir, { recursive: true });
      assert.equal(isSlotSeeded(blueDir), false);

      bootstrapSlots({
        runtimeDir,
        repoRoot,
        installDeps: false,
      });

      assert.equal(isSlotSeeded(blueDir), true);
      assert.equal(isSlotSeeded(greenDir), true);
      assert.ok(existsSync(join(blueDir, SLOT_SEEDED_MARKER)));
      assert.ok(existsSync(join(greenDir, SLOT_SEEDED_MARKER)));
      assert.ok(existsSync(join(blueDir, "pnpm-workspace.yaml")));
      assert.ok(existsSync(join(blueDir, "package.json")));
      const slotPkg = JSON.parse(readFileSync(join(blueDir, "package.json"), "utf8")) as {
        private?: boolean;
        devDependencies?: Record<string, string>;
      };
      assert.equal(slotPkg.private, true);
      assert.ok(typeof slotPkg.devDependencies?.oxlint === "string");
      assert.ok(typeof slotPkg.devDependencies?.oxfmt === "string");
      assert.ok(typeof slotPkg.devDependencies?.typescript === "string");
      assert.ok(existsSync(join(blueDir, "packages", "agent", "src", "index.ts")));
      assert.ok(existsSync(join(blueDir, "packages", "core", "src", "index.ts")));
      assert.ok(existsSync(join(blueDir, "packages", "channel-telegram", "src", "index.ts")));

      // Verify no lingering .tmp- or .old- directories remain
      const slotEntries = readdirSync(join(runtimeDir, "slots"));
      assert.deepEqual(slotEntries.toSorted(), ["blue", "green"]);

      // Verify forceResync replaces cleanly without leaving temp dirs
      bootstrapSlots({
        runtimeDir,
        repoRoot,
        installDeps: false,
        forceResync: true,
      });
      const afterResync = readdirSync(join(runtimeDir, "slots"));
      assert.deepEqual(afterResync.toSorted(), ["blue", "green"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates Host headers properly for loopback, tailnet IPs, IPv6, and missing Host", () => {
    assert.equal(isAllowedHost(undefined, []), false);
    assert.equal(isAllowedHost("", []), false);
    assert.equal(isAllowedHost("localhost:3030", []), true);
    assert.equal(isAllowedHost("127.0.0.1:3030", []), true);
    assert.equal(isAllowedHost("[::1]:3030", []), true);
    assert.equal(isAllowedHost("::1", []), true);
    assert.equal(isAllowedHost("pi-phoenix:3030", []), true);
    assert.equal(isAllowedHost("my-node.tail1234.ts.net:3030", []), true);
    assert.equal(isAllowedHost("100.101.102.103:3030", []), true);
    assert.equal(isAllowedHost("[fd7a:115c:a1e0::1]:3030", []), true);
    assert.equal(isAllowedHost("100.63.0.1:3030", []), false);
    assert.equal(isAllowedHost("evil.example.com:3030", []), false);
    assert.equal(isAllowedHost("custom.example.com:3030", ["custom.example.com"]), true);
  });
});
