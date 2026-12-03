import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { AgentConfig } from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";
import { SkillManager } from "../src/skills.ts";

function makeTempConfig(rootDir: string): AgentConfig {
  const dataDir = join(rootDir, "data");
  const liveDir = join(rootDir, "live");
  const stagingDir = join(rootDir, "staging");
  const workspaceDir = join(rootDir, "workspace");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(liveDir, { recursive: true });
  mkdirSync(stagingDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  return {
    telegramBotToken: "",
    allowedTelegramUserId: 42,
    provider: "faux",
    modelId: "faux-1",
    dataDir,
    liveDir,
    stagingDir,
    workspaceDir,
    slot: "blue",
    generation: 1,
    heartbeatIntervalMs: 60_000,
    headless: true,
  };
}

function fakeModels() {
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

function qualifyingSkillResponses() {
  return [
    fauxAssistantMessage(fauxToolCall("missing_probe", {}), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("current_time", {}), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("memory_search", { query: "probe" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("Verified: checks passed."),
  ];
}

describe("Phoenix skills", () => {
  it("preserves the SkillManager public method names and arities", () => {
    const surface = Object.fromEntries(
      [
        "list",
        "search",
        "show",
        "invoke",
        "finishCapture",
        "listDrafts",
        "showDraft",
        "approveDraft",
        "rejectDraft",
      ].map((name) => [
        name,
        (
          Object.getOwnPropertyDescriptor(SkillManager.prototype, name)?.value as
            | { length: number }
            | undefined
        )?.length,
      ]),
    );
    assert.deepEqual(surface, {
      list: 1,
      search: 3,
      show: 2,
      invoke: 3,
      finishCapture: 5,
      listDrafts: 1,
      showDraft: 1,
      approveDraft: 3,
      rejectDraft: 2,
    });
  });

  it("discovers, searches, renders prose, invokes typed entrypoints, and persists usage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-skills-"));
    try {
      const config = makeTempConfig(dir);
      const proseDir = join(config.workspaceDir!, "skills", "release");
      const typedDir = join(config.workspaceDir!, "skills", "deploy-service");
      mkdirSync(proseDir, { recursive: true });
      mkdirSync(typedDir, { recursive: true });
      writeFileSync(
        join(proseDir, "SKILL.md"),
        "# Release\n\nPublish version {{version}} and verify the artifact.\n",
      );
      writeFileSync(
        join(typedDir, "SKILL.md"),
        "---\ndescription: Deploy a service safely\n---\n# Deploy Service\n\nUse the typed entrypoint.\n",
      );
      writeFileSync(
        join(typedDir, "skill.ts"),
        "export default { invoke: (input) => `deployed ${String(input.service)}` };\n",
      );

      const { models } = fakeModels();
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
        now: () => 1_700_000_000_000,
      });
      const hits = await runtime.searchSkills("deploy");
      assert.deepEqual(
        hits.map((hit) => hit.name),
        ["deploy-service"],
      );
      assert.equal(hits[0]?.executable, true);
      assert.match(await runtime.showSkill("release"), /{{version}}/);

      const prose = await runtime.invokeSkill("release", { version: "v2" });
      assert.equal(prose.mode, "prose");
      assert.match(prose.text, /Publish version v2/);

      const typed = await runtime.invokeSkill("deploy-service", { service: "api" });
      assert.equal(typed.mode, "executable");
      assert.equal(typed.text, "deployed api");
      await runtime.close();

      const reopened = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const skills = await reopened.listSkills();
        assert.equal(skills.find((skill) => skill.name === "release")?.useCount, 1);
        assert.equal(skills.find((skill) => skill.name === "deploy-service")?.useCount, 1);
        assert.equal(
          skills.find((skill) => skill.name === "deploy-service")?.lastUsedAt,
          1_700_000_000_000,
        );
      } finally {
        await reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stages qualifying recovered workflows with redacted steps and owner approval", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-skill-capture-"));
    try {
      const config = makeTempConfig(dir);
      const secret = "ghp_abcdefghijklmnop";
      const email = "alice@example.test";
      const ssn = "123-45-6789";
      const { faux, models } = fakeModels();
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("unavailable_deploy_probe", {
            token: secret,
            email,
            cookie: "session=private",
            ssn,
            fullName: "Alice Example",
            context: "paraphrased request",
          }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(fauxToolCall("current_time", {}), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("memory_search", { query: "deploy recovery" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage(
          "Verified: Alice Example completed the recovered workflow successfully.",
        ),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
        now: () => 1_700_000_000_000,
      });
      try {
        const reply = await runtime.prompt("Deploy and recover if needed", {
          requestId: "skill-capture-1",
        });
        assert.match(reply, /Drafted a reusable workflow/);

        const drafts = await runtime.listSkillDrafts();
        assert.equal(drafts.length, 1);
        const draft = drafts[0]!;
        const content = runtime.showSkillDraft(draft.id);
        assert.match(content, /unavailable_deploy_probe/);
        assert.match(content, /current_time/);
        assert.match(content, /memory_search/);
        // #218: the *values* are the reusable part, so the step shows the real arguments.
        assert.match(content, /"query": "deploy recovery"/);
        assert.doesNotMatch(content, /"fieldCount"/);
        // #218: the failure keeps its reason and names the call that recovered it.
        assert.match(content, /`unavailable_deploy_probe`\) failed: .*not available/);
        assert.match(content, /Recovered by step \d+ \(`current_time`\)/);
        assert.doesNotMatch(content, /<harness>/);
        assert.doesNotMatch(content, new RegExp(secret));
        assert.doesNotMatch(content, /alice@example\.test/);
        assert.doesNotMatch(content, /123-45-6789/);
        // Pattern redaction covers credentials and headers; a free-text display name is recorded
        // verbatim because #218 asks for argument values, and no pattern can find an arbitrary name.
        assert.match(content, /"fullName": "Alice Example"/);
        assert.match(content, /"cookie": "\[redacted-header\]"/);

        const approved = await runtime.approveSkillDraft(draft.id, "deploy-recovery");
        assert.equal(approved.name, "deploy-recovery");
        assert.equal((await runtime.listSkillDrafts()).length, 0);
        assert.match(
          readFileSync(join(config.workspaceDir!, "skills", "deploy-recovery", "SKILL.md"), "utf8"),
          /Known failure modes/,
        );
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never stages a draft containing a secret (#218)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-skill-secrets-"));
    try {
      const config = makeTempConfig(dir);
      // Built at runtime on purpose: a literal that looks like a live credential is rejected by
      // GitHub push protection (GH013), so a realistic fixture must never be written to a file.
      const slackToken = ["xox", "b", "-4123", "9876", "-4567", "-abcdEFGHijklMNOP"].join("");
      const githubToken = ["gh", "p_", "Zx9Qw3Er7Ty1Ui5Op2As4Df6Gh7Jk8"].join("");
      const cookieValue = "session=abc123def456ghi789jkl";
      const homePath = "/home/phoenix/workspace/private-notes.txt";
      const { faux, models } = fakeModels();
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("unavailable_probe", {
            token: slackToken,
            pat: githubToken,
            headers: { Cookie: cookieValue },
            path: homePath,
          }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(fauxToolCall("current_time", {}), { stopReason: "toolUse" }),
        fauxAssistantMessage(
          fauxToolCall("memory_search", { query: "cross-spawn override", limit: 3 }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Verified: checks passed."),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
        now: () => 1_700_000_000_000,
      });
      try {
        await runtime.prompt("Reproduce the redaction behaviour", { requestId: "secrets-1" });
        const drafts = await runtime.listSkillDrafts();
        assert.equal(drafts.length, 1);
        const content = runtime.showSkillDraft(drafts[0]!.id);

        // The concrete argument that makes this workflow reusable survives.
        assert.match(content, /"query": "cross-spawn override"/);
        assert.match(content, /"limit": 3/);
        // Every secret is replaced by an explicit marker, and the raw value is gone.
        assert.match(content, /\[redacted/);
        assert.doesNotMatch(content, new RegExp(slackToken));
        assert.doesNotMatch(content, new RegExp(githubToken));
        assert.doesNotMatch(content, new RegExp(cookieValue));
        assert.doesNotMatch(content, /\/home\/phoenix/);
        assert.match(content, /"Cookie": "\[redacted-header\]"/);
        assert.match(content, /"path": "\[redacted-path\]"/);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bounds a huge argument value with an explicit omission marker (#218)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-skill-bounds-"));
    try {
      const config = makeTempConfig(dir);
      const huge = "x".repeat(5_000);
      const { faux, models } = fakeModels();
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("missing_probe", {}), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("current_time", {}), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("bash", { command: "pnpm test", content: huge }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Verified: checks passed."),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
        now: () => 1_700_000_000_000,
      });
      try {
        await runtime.prompt("Bound a large argument", { requestId: "bounds-1" });
        const drafts = await runtime.listSkillDrafts();
        assert.equal(drafts.length, 1);
        const content = runtime.showSkillDraft(drafts[0]!.id);
        assert.match(content, /…\[\d+ chars\]/);
        assert.ok(!content.includes(huge), "the 5k value must not be embedded whole");
        assert.ok(
          content.length < 8_000,
          `draft stayed small (was ${String(content.length)} chars)`,
        );
        // #218: the command that proved the result, not "the turn said it worked".
        assert.match(content, /^## Verification$/m);
        // The tool ran in an empty staging dir, so the command failed; the citation says so.
        assert.match(content, /- Step 3 ran `pnpm test` \(failed\)\./);
        assert.match(content, /- The turn reported: Verified: checks passed\./);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not stage a draft whose steps recorded no arguments (#218)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-skill-silent-"));
    try {
      const config = makeTempConfig(dir);
      const { faux, models } = fakeModels();
      // Three distinct tools, a recovered failure, a verification: every existing gate is met. Only
      // the new one fails, because no step carries an argument a reader could act on.
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("missing_probe", {}), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("current_time", {}), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("cron_list", {}), { stopReason: "toolUse" }),
        fauxAssistantMessage("Verified: checks passed."),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
        now: () => 1_700_000_000_000,
      });
      try {
        const reply = await runtime.prompt("Silent workflow", { requestId: "silent-1" });
        assert.doesNotMatch(reply, /Drafted a reusable workflow/);
        assert.equal((await runtime.listSkillDrafts()).length, 0);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names a draft after its goal and keeps the capture id as metadata (#218)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-skill-naming-"));
    try {
      const config = makeTempConfig(dir);
      const { faux, models } = fakeModels();
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("missing_probe", {}), { stopReason: "toolUse" }),
        fauxAssistantMessage(
          fauxToolCall("memory_search", { query: "cross-spawn override", limit: 3 }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(fauxToolCall("current_time", {}), { stopReason: "toolUse" }),
        fauxAssistantMessage("Verified: checks passed."),
      ]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
        now: () => 1_700_000_000_000,
      });
      try {
        await runtime.prompt("Fix the cross-spawn override advisory and prove CI is green", {
          requestId: "naming-1",
        });
        const drafts = await runtime.listSkillDrafts();
        assert.equal(drafts.length, 1);
        const draft = drafts[0]!;
        assert.equal(draft.name, "fix-the-cross-spawn-override-advisory");
        assert.notEqual(draft.name, draft.id);
        assert.equal(draft.goal, "Fix the cross-spawn override advisory and prove CI is green");

        const content = runtime.showSkillDraft(draft.id);
        assert.match(content, /^# fix-the-cross-spawn-override-advisory$/m);
        assert.match(content, /^name: fix-the-cross-spawn-override-advisory$/m);
        // The opaque capture id survives as metadata, not as the title.
        assert.match(content, new RegExp(`^draft: ${draft.id}$`, "m"));
        assert.match(content, /^## Goal$/m);
        assert.match(content, /^## Trigger$/m);

        // Approving without an explicit name promotes the derived one.
        const approved = await runtime.approveSkillDraft(draft.id);
        assert.equal(approved.name, "fix-the-cross-spawn-override-advisory");
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still lists drafts staged before #218 recorded a goal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-skill-legacy-"));
    try {
      const config = makeTempConfig(dir);
      const legacyDir = join(config.workspaceDir!, "skills", ".drafts", "workflow-legacy-00aa11bb");
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(
        join(legacyDir, "SKILL.md"),
        '---\nname: workflow-legacy-00aa11bb\ndescription: Captured 4-tool workflow awaiting owner review\n---\n\n# workflow-legacy-00aa11bb\n\n## Steps\n\n1. Call `memory_search` with:\n\n```json\n{\n  "type": "object",\n  "fieldCount": 2\n}\n```\n',
      );
      const { models } = fakeModels();
      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
        now: () => 1_700_000_000_000,
      });
      try {
        const drafts = await runtime.listSkillDrafts();
        assert.equal(drafts.length, 1);
        assert.equal(drafts[0]!.id, "workflow-legacy-00aa11bb");
        assert.equal(drafts[0]!.name, "workflow-legacy-00aa11bb");
        assert.equal(drafts[0]!.goal, null);
        assert.equal(drafts[0]!.toolCount, 0);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps queued skill captures isolated by submission transcript range", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-skill-concurrent-"));
    try {
      const config = makeTempConfig(dir);
      const { faux, models } = fakeModels();
      faux.setResponses([...qualifyingSkillResponses(), ...qualifyingSkillResponses()]);

      const runtime = await createPhoenixRuntime({
        config,
        models,
        onSwapRequested: () => undefined,
      });
      try {
        const first = runtime.prompt("First workflow", { requestId: "capture:first" });
        const second = runtime.prompt("Second workflow", {
          requestId: "capture:second",
          whenBusy: "followUp",
        });
        const replies = await Promise.all([first, second]);
        assert.ok(replies.every((reply) => reply.includes("Drafted a reusable workflow")));
        const drafts = await runtime.listSkillDrafts();
        assert.equal(drafts.length, 2);
        // #218: each capture takes the goal of *its* submission range, so the names stay distinct.
        assert.deepEqual(drafts.map((draft) => draft.name).toSorted(), [
          "first-workflow",
          "second-workflow",
        ]);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reuses core's atomic writer instead of keeping a second one (#123)", () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../src/skills/drafts.ts"),
      "utf8",
    );
    assert.match(source, /import \{[^}]*\bwriteFileAtomic\b[^}]*\} from "@pi-phoenix\/core";/);
    // A local writer would drift from the randomUUID + "wx" guarantee core now enforces.
    assert.doesNotMatch(source, /function writeFileAtomic/);
  });
});
