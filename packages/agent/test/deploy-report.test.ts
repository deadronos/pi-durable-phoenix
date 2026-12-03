import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildDeployReport,
  diffTrees,
  diffWorkingTreeVsGit,
  formatDeployReport,
  resolveOriginMain,
} from "@pi-phoenix/core";

const PACKAGES = ["agent", "core", "memory"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

function createRepoFixture(root: string): void {
  for (const pkg of PACKAGES) {
    mkdirSync(join(root, "packages", pkg, "src"), { recursive: true });
    writeFileSync(
      join(root, "packages", pkg, "src", "index.ts"),
      `export const name = "${pkg}";\n`,
    );
  }
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "phoenix-test@example.com");
  git(root, "config", "user.name", "Phoenix Test");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "initial");
  // Pin a local origin/main so no network access is ever required.
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
}

function seedSlot(root: string, repoRoot: string): string {
  const slotDir = join(root, "runtime", "slots", "blue");
  for (const pkg of PACKAGES) {
    cpSync(join(repoRoot, "packages", pkg), join(slotDir, "packages", pkg), { recursive: true });
  }
  return slotDir;
}

function writeHistory(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true });
  const events = [
    {
      timestamp: "2026-11-30T14:12:40.603Z",
      type: "boot",
      slot: "blue",
      generation: 3,
      summary: 'Slot "blue" (gen 3) booted healthy (pid=21)',
    },
    {
      timestamp: "2026-11-30T14:24:19.457Z",
      type: "swap",
      slot: "green",
      generation: 4,
      summary: "Executing atomic swap: blue -> green",
    },
  ];
  writeFileSync(
    join(dataDir, "deploy-history.jsonl"),
    `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
  );
}

describe("deploy report", () => {
  it("diffs two working trees by content", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-difftrees-"));
    try {
      const a = join(dir, "a");
      const b = join(dir, "b");
      mkdirSync(join(a, "nested"), { recursive: true });
      mkdirSync(join(b, "nested"), { recursive: true });
      writeFileSync(join(a, "same.ts"), "export const x = 1;\n");
      writeFileSync(join(b, "same.ts"), "export const x = 1;\n");
      writeFileSync(join(a, "nested", "changed.ts"), "export const y = 1;\n");
      writeFileSync(join(b, "nested", "changed.ts"), "export const y = 2;\n");
      writeFileSync(join(a, "only-a.ts"), "a\n");
      writeFileSync(join(b, "only-b.ts"), "b\n");

      const equal = diffTrees(join(a, "nested"), join(b, "nested"));
      assert.equal(equal.equal, false);
      assert.deepEqual(equal.modified, ["changed.ts"]);

      const full = diffTrees(a, b);
      assert.equal(full.checked, 4);
      assert.deepEqual(full.onlyA, ["only-a.ts"]);
      assert.deepEqual(full.onlyB, ["only-b.ts"]);
      assert.deepEqual(full.modified, ["nested/changed.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compares a working tree against a git ref without network access", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-gitdiff-"));
    try {
      createRepoFixture(dir);
      const ref = (await resolveOriginMain(dir)).commit;
      assert.ok(ref !== null);

      const clean = await diffWorkingTreeVsGit({
        repoRoot: dir,
        ref: ref ?? "",
        relPath: "packages/core/src",
      });
      assert.equal(clean.equal, true, clean.error ?? "expected identical trees");

      appendFileSync(join(dir, "packages", "core", "src", "index.ts"), "// drift\n");
      writeFileSync(join(dir, "packages", "core", "src", "extra.ts"), "export const extra = 1;\n");

      const dirty = await diffWorkingTreeVsGit({
        repoRoot: dir,
        ref: ref ?? "",
        relPath: "packages/core/src",
      });
      assert.equal(dirty.equal, false);
      assert.deepEqual(dirty.modified, ["packages/core/src/index.ts"]);
      assert.deepEqual(dirty.onlyB, ["packages/core/src/extra.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("builds a clean report when slot, image template and origin/main agree", async () => {
    const root = mkdtempSync(join(tmpdir(), "phoenix-deployreport-"));
    try {
      createRepoFixture(root);
      const slotDir = seedSlot(root, root);
      const dataDir = join(root, "runtime", "data");
      writeHistory(dataDir);

      const report = await buildDeployReport({
        dataDir,
        slot: "blue",
        generation: 3,
        liveDir: slotDir,
        stagingDir: join(root, "runtime", "slots", "green"),
      });

      assert.equal(report.imageRoot, root);
      assert.deepEqual([...report.packagesCompared].toSorted(), [...PACKAGES].toSorted());
      assert.equal(report.slotVsImage?.equal, true);
      assert.equal(report.imageVsOrigin?.equal, true);
      assert.ok(report.originMain.commit !== null);
      assert.equal(report.history.length, 2);
      assert.equal(report.history[0]?.type, "swap");
      assert.deepEqual(report.warnings, []);

      const text = formatDeployReport(report, { timeZone: "Europe/Berlin" });
      assert.match(text, /Deploy report — slot blue \(gen 3\)/);
      assert.match(text, /origin\/main: [0-9a-f]{7}/);
      assert.match(text, /Slot vs image: ✅ identical/);
      assert.match(text, /Image vs origin\/main: ✅ identical/);
      assert.match(text, /Executing atomic swap: blue -> green/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports slot drift when the image was rebuilt without resyncing", async () => {
    const root = mkdtempSync(join(tmpdir(), "phoenix-deploydrift-"));
    try {
      createRepoFixture(root);
      const slotDir = seedSlot(root, root);
      const dataDir = join(root, "runtime", "data");
      writeHistory(dataDir);

      appendFileSync(join(slotDir, "packages", "agent", "src", "index.ts"), "// stale slot\n");

      const report = await buildDeployReport({
        dataDir,
        slot: "blue",
        generation: 3,
        liveDir: slotDir,
        stagingDir: join(root, "runtime", "slots", "green"),
      });

      assert.equal(report.slotVsImage?.equal, false);
      assert.deepEqual(report.slotVsImage?.modified, ["packages/agent/src/index.ts"]);
      assert.equal(report.imageVsOrigin?.equal, true);
      assert.ok(report.warnings.some((warning) => warning.includes("without resyncing slots")));

      const text = formatDeployReport(report);
      assert.match(text, /Slot vs image: ❌ drift/);
      assert.match(text, /without resyncing slots/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds the clone when PHOENIX_WORKSPACE_DIR is the parent directory", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "phoenix-workspace-"));
    try {
      const cloneRoot = join(workspace, "pi-durable-phoenix");
      mkdirSync(cloneRoot, { recursive: true });
      createRepoFixture(cloneRoot);

      // Stand-in for /app: an image tree without .git, with slots beneath it.
      const imageRoot = join(workspace, "image");
      const slotDir = join(imageRoot, "runtime", "slots", "blue");
      for (const pkg of PACKAGES) {
        cpSync(join(cloneRoot, "packages", pkg, "src"), join(imageRoot, "packages", pkg, "src"), {
          recursive: true,
        });
        cpSync(join(cloneRoot, "packages", pkg, "src"), join(slotDir, "packages", pkg, "src"), {
          recursive: true,
        });
      }

      const dataDir = join(imageRoot, "runtime", "data");
      writeHistory(dataDir);

      const report = await buildDeployReport({
        dataDir,
        slot: "blue",
        generation: 3,
        liveDir: slotDir,
        stagingDir: join(imageRoot, "runtime", "slots", "green"),
        workspaceDir: workspace,
      });

      assert.equal(report.imageRoot, imageRoot);
      assert.ok(
        report.originMain.commit !== null,
        `expected origin/main from the nested clone, got: ${report.originMain.error ?? "none"}`,
      );
      assert.equal(report.slotVsImage?.equal, true);
      assert.equal(report.imageVsOrigin?.equal, true);
      assert.deepEqual(report.warnings, []);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("degrades to history-only when no image template is reachable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-deploydegraded-"));
    try {
      const dataDir = join(dir, "data");
      writeHistory(dataDir);
      const report = await buildDeployReport({
        dataDir,
        slot: "green",
        generation: 7,
        liveDir: join(dir, "nowhere", "slots", "green"),
        stagingDir: join(dir, "nowhere", "slots", "blue"),
      });

      assert.equal(report.imageRoot, null);
      assert.equal(report.slotVsImage, null);
      assert.equal(report.imageVsOrigin, null);
      assert.equal(report.history.length, 2);
      assert.ok(report.warnings.some((warning) => warning.includes("Image template not found")));

      const text = formatDeployReport(report);
      assert.match(text, /Image template: ⚠️ not found/);
      assert.match(text, /Recent events:/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
