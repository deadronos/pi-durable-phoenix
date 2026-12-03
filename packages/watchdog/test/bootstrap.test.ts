import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  activateSlot,
  bootstrapSlots,
  isSlotSeeded,
  SLOT_SEEDED_MARKER,
  stageCandidate,
} from "../src/bootstrap.ts";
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
        scripts?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      assert.equal(slotPkg.private, true);
      assert.ok(typeof slotPkg.devDependencies?.oxlint === "string");
      assert.ok(typeof slotPkg.devDependencies?.oxfmt === "string");
      assert.ok(typeof slotPkg.devDependencies?.typescript === "string");
      // Agent guidance travels with the slot (issue #22): AGENTS.md, docs/, scripts/
      assert.ok(existsSync(join(blueDir, "AGENTS.md")));
      assert.ok(existsSync(join(blueDir, "docs", "agents", "architecture.md")));
      assert.ok(existsSync(join(blueDir, "docs", "DESIGN.md")));
      assert.ok(existsSync(join(blueDir, "scripts", "check-agent-docs.ts")));
      assert.ok(typeof slotPkg.scripts?.["docs:check"] === "string");

      assert.ok(existsSync(join(blueDir, "packages", "agent", "src", "index.ts")));
      assert.ok(existsSync(join(blueDir, "packages", "core", "src", "index.ts")));
      assert.ok(existsSync(join(blueDir, "packages", "core", "src", "deploy-report.ts")));
      assert.ok(existsSync(join(blueDir, "packages", "core", "src", "deploy", "types.ts")));
      assert.ok(existsSync(join(blueDir, "packages", "agent", "src", "deploy-report.ts")));
      assert.ok(existsSync(join(blueDir, "packages", "agent", "src", "deploy", "tree.ts")));
      assert.ok(existsSync(join(blueDir, "packages", "agent", "src", "deploy", "git.ts")));
      assert.ok(existsSync(join(blueDir, "packages", "agent", "src", "deploy", "report.ts")));
      assert.ok(
        existsSync(
          join(
            blueDir,
            "packages",
            "channel-telegram",
            "src",
            "commands",
            "format-deploy-report.ts",
          ),
        ),
      );
      assert.ok(existsSync(join(blueDir, "packages", "backups", "src", "index.ts")));
      assert.ok(existsSync(join(blueDir, "packages", "backups", "src", "worker.ts")));
      assert.ok(existsSync(join(blueDir, "packages", "memory", "src", "index.ts")));
      assert.ok(existsSync(join(blueDir, "packages", "memory", "src", "storage.ts")));
      assert.ok(existsSync(join(blueDir, "packages", "memory", "src", "extension.ts")));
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

  it("stages a candidate and restores the previous slot without replacing its files", () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-candidate-"));
    try {
      const options = { runtimeDir, repoRoot, installDeps: false };
      bootstrapSlots(options);
      const oldFile = join(runtimeDir, "slots", "blue", "operator-edit");
      writeFileSync(oldFile, "preserve");
      assert.deepEqual(stageCandidate(options), { slot: "green", previous: "blue" });
      assert.deepEqual(activateSlot(runtimeDir, "green"), { slot: "green", generation: 2 });
      assert.deepEqual(activateSlot(runtimeDir, "blue", true), { slot: "blue", generation: 3 });
      assert.equal(readFileSync(oldFile, "utf8"), "preserve");
      assert.equal(readFileSync(join(runtimeDir, "current", "operator-edit"), "utf8"), "preserve");
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("copies AGENTS.md and scripts into the runtime image (issue #22)", () => {
    const dockerfile = readFileSync(join(repoRoot, "Dockerfile"), "utf8");
    const copyLines = dockerfile
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("COPY "));

    assert.ok(
      copyLines.some((line) => /^COPY\s+AGENTS\.md\s/.test(line)),
      "Dockerfile must COPY AGENTS.md so the progressive-disclosure docs reach /app",
    );
    assert.ok(
      copyLines.some((line) => /^COPY\s+scripts\s/.test(line)),
      "Dockerfile must COPY scripts/ so `pnpm docs:check` works inside the container",
    );
    assert.ok(
      copyLines.some((line) => /^COPY\s+docs\s/.test(line)),
      "Dockerfile must COPY docs/ for the AGENTS.md links to resolve",
    );
    assert.ok(
      copyLines.some((line) =>
        /^COPY\s+packages\/memory\/package\.json\s+packages\/memory\/tsconfig\.json\s+\.\/packages\/memory\/$/.test(
          line,
        ),
      ),
      "Dockerfile must COPY packages/memory manifests before pnpm install",
    );
    assert.ok(
      copyLines.some((line) =>
        /^COPY\s+packages\/backups\/package\.json\s+packages\/backups\/tsconfig\.json\s+\.\/packages\/backups\/$/.test(
          line,
        ),
      ),
      "Dockerfile must COPY packages/backups manifests before pnpm install",
    );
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
