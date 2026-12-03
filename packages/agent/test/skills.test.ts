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
      const arbitraryPii = "Alice Example lives at 123 Main Street";
      const { faux, models } = fakeModels();
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("unavailable_deploy_probe", {
            token: secret,
            email,
            cookie: "session=private",
            ssn,
            fullName: "Alice Example",
            context: arbitraryPii,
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
        assert.match(content, /"fieldCount": 6/);
        assert.match(content, /Raw tool output omitted before draft persistence/);
        assert.doesNotMatch(content, new RegExp(secret));
        assert.doesNotMatch(content, /alice@example\.test/);
        assert.doesNotMatch(content, /123-45-6789/);
        assert.doesNotMatch(content, /Alice Example/);
        assert.doesNotMatch(content, /123 Main Street/);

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
        assert.equal((await runtime.listSkillDrafts()).length, 2);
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
