import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkAgentDocs,
  MAX_AGENTS_MD_LINES,
  MAX_ENTRIES_PER_TOPIC,
  parseLearningFile,
} from "../../../scripts/check-agent-docs.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function createMinimalFixture(dir: string): void {
  mkdirSync(join(dir, "docs", "agents", "learnings"), { recursive: true });
  writeFileSync(
    join(dir, "AGENTS.md"),
    "# AGENTS.md\n\n- [docs/agents/tech-stack.md](docs/agents/tech-stack.md)\n- [docs/agents/learnings/README.md](docs/agents/learnings/README.md)\n",
    "utf8",
  );
  writeFileSync(join(dir, "docs", "agents", "tech-stack.md"), "# Tech Stack\n", "utf8");
  writeFileSync(
    join(dir, "docs", "agents", "learnings", "README.md"),
    "# Agent Learnings\n\n- [toolchain.md](toolchain.md)\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "docs", "agents", "learnings", "toolchain.md"),
    "# Learnings: Toolchain\n\n2026-11-30T17:00Z [test]\nSample learning text.\n",
    "utf8",
  );
}

describe("Agent Docs & Learnings Checker (#20)", () => {
  it("passes cleanly on the real repository", () => {
    const result = checkAgentDocs({ repoRoot, nowMs: Date.parse("2026-11-30T18:00Z") });
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.ok(result.stats.agentsMdLines <= MAX_AGENTS_MD_LINES);
    assert.ok(result.stats.topicFiles >= 3);
    // No floor on entries: consolidation empties a topic file once its rules are promoted (#123,
    // 14 -> 0 on 2026-12-02). Counting is covered by the fixture tests below.
    assert.ok(result.stats.totalLearnings >= 0);
    assert.deepEqual(result.warnings, []);
  });

  it("rejects malformed timestamps, missing bodies, broken links, and oversized AGENTS.md", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-agent-docs-err-"));
    try {
      createMinimalFixture(dir);
      writeFileSync(
        join(dir, "AGENTS.md"),
        `${"# AGENTS.md\n".repeat(MAX_AGENTS_MD_LINES + 2)}- [missing](docs/agents/nope.md)\n`,
        "utf8",
      );
      writeFileSync(
        join(dir, "docs", "agents", "learnings", "toolchain.md"),
        "# Learnings: Toolchain\n\nnot-a-timestamp\nsome text\n\n2026-11-30T17:00Z\n",
        "utf8",
      );

      const result = checkAgentDocs({ repoRoot: dir, nowMs: Date.parse("2026-11-30T18:00Z") });
      assert.equal(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes("AGENTS.md has")));
      assert.ok(result.errors.some((e) => e.includes("links to missing file")));
      assert.ok(result.errors.some((e) => e.includes("ISO-8601 UTC timestamp")));
      assert.ok(result.errors.some((e) => e.includes("missing learning text")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits consolidation warnings when topic count or age thresholds are exceeded", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-agent-docs-consolidate-"));
    try {
      createMinimalFixture(dir);
      const entries = Array.from(
        { length: MAX_ENTRIES_PER_TOPIC },
        (_, i) => `2026-10-01T10:0${String(i)}Z [topic]\nLearning #${String(i + 1)}.`,
      ).join("\n\n");
      writeFileSync(
        join(dir, "docs", "agents", "learnings", "toolchain.md"),
        `# Learnings: Toolchain\n\n${entries}\n`,
        "utf8",
      );

      const result = checkAgentDocs({ repoRoot: dir, nowMs: Date.parse("2026-11-30T18:00Z") });
      assert.equal(result.ok, true, JSON.stringify(result.errors));
      assert.ok(result.warnings.some((w) => w.includes("Consolidation suggested")));
      assert.ok(result.warnings.some((w) => w.includes("older than")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("alerts on doc drift when mapped code changes without updating corresponding docs", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-agent-docs-drift-"));
    try {
      createMinimalFixture(dir);

      const drifted = checkAgentDocs({
        repoRoot: dir,
        nowMs: Date.parse("2026-11-30T18:00Z"),
        changedFiles: ["Dockerfile", "packages/watchdog/src/bootstrap.ts"],
      });
      assert.equal(drifted.ok, true);
      assert.ok(drifted.warnings.some((w) => w.includes("deploy-and-runtime.md")));

      const synced = checkAgentDocs({
        repoRoot: dir,
        nowMs: Date.parse("2026-11-30T18:00Z"),
        changedFiles: ["Dockerfile", "docs/agents/deploy-and-runtime.md"],
      });
      assert.equal(synced.ok, true);
      assert.equal(synced.warnings.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scopes learning-file suppression to the rule that learning covers (#123)", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-agent-docs-scope-"));
    try {
      createMinimalFixture(dir);
      const run = (changedFiles: string[]) =>
        checkAgentDocs({
          repoRoot: dir,
          nowMs: Date.parse("2026-11-30T18:00Z"),
          changedFiles,
        });

      // An unrelated learning edit must not mask deploy drift.
      const unrelated = run([
        "packages/agent/src/deploy/git.ts",
        "docs/agents/learnings/toolchain.md",
      ]);
      assert.ok(
        unrelated.warnings.some((w) => w.includes("Doc-drift check (deploy / runtime)")),
        "toolchain learnings touched, deploy drift still reported",
      );
      // The learning topic that covers the rule does count as its doc update.
      const covering = run(["Dockerfile", "docs/agents/learnings/deploy.md"]);
      assert.equal(
        covering.warnings.filter((w) => w.includes("Doc-drift check (deploy / runtime)")).length,
        0,
      );
      // Two rules drift, one covering learning file: only that rule is satisfied.
      const both = run([
        "Dockerfile",
        "packages/core/src/ipc.ts",
        "docs/agents/learnings/deploy.md",
      ]);
      assert.equal(
        both.warnings.filter((w) => w.includes("Doc-drift check (deploy / runtime)")).length,
        0,
      );
      assert.equal(
        both.warnings.filter((w) => w.includes("Doc-drift check (package architecture)")).length,
        1,
        "runtime learnings were not touched, so architecture drift is still reported",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses valid multi-line learning blocks cleanly", () => {
    const parsed = parseLearningFile(
      "test.md",
      "# Learnings: Test\n\n2026-11-30T17:05Z [a, b]\nLine 1.\nLine 2.\n",
    );
    assert.equal(parsed.errors.length, 0);
    assert.equal(parsed.entries.length, 1);
    assert.equal(parsed.entries[0]?.timestampIso, "2026-11-30T17:05Z");
    assert.equal(parsed.entries[0]?.body, "Line 1.\nLine 2.");
  });
});
