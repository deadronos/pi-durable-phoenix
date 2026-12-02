import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  type AgentConfig,
  classifyToolName,
  createDefaultPhoenixConfig,
  evaluateToolPermission,
  getPhoenixConfigPath,
} from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";

function makeTempConfig(rootDir: string): AgentConfig {
  const dataDir = join(rootDir, "data");
  const liveDir = join(rootDir, "slots", "blue");
  const stagingDir = join(rootDir, "slots", "green");
  const workspaceDir = join(rootDir, "workspace");
  for (const dir of [dataDir, liveDir, stagingDir, workspaceDir])
    mkdirSync(dir, { recursive: true });
  return {
    telegramBotToken: "",
    allowedTelegramUserId: 11111,
    provider: "faux",
    modelId: "faux-1",
    dataDir,
    liveDir,
    stagingDir,
    workspaceDir,
    slot: "blue",
    generation: 1,
    heartbeatIntervalMs: 500,
    headless: true,
  };
}

describe("every registered tool is classified exactly once (#114 review, 006)", () => {
  it("holds no name that only the closed default knows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-tool-classify-"));
    try {
      const config = makeTempConfig(dir);
      // Enable code mode so the sweep sees its two nested model bridges as well: they are the names a
      // guest could otherwise reach through a nested `tools.<x>` call in a codemode script.
      const full = createDefaultPhoenixConfig(config);
      writeFileSync(
        getPhoenixConfigPath(config.dataDir),
        JSON.stringify({ ...full, codemode: { ...full.codemode, enabled: true } }),
      );
      const models = createModels();
      models.setProvider(fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] }).provider);
      const runtime = await createPhoenixRuntime({ config, onSwapRequested: () => undefined });
      try {
        const names = runtime.toolExposure().names;
        assert.ok(names.length > 20, `the sweep must see the real surface, got ${names.length}`);
        assert.ok(
          names.includes("codemode") && names.includes("pi.codemode.models.classify"),
          `code mode must be part of the sweep, got ${names.join(", ")}`,
        );

        // The invariant the review asked for: no tool reaches a `trusted` or `guest` user through the
        // *default* ("requires role owner") because a rule forgot its name. A rename such as
        // `tool_search` → `search_tools` used to be invisible here — it simply disappeared for both
        // roles — so this assertion is the one that turns that into a failure.
        const unclassified = names.filter((name) => classifyToolName(name) === "unclassified");
        assert.deepEqual(
          unclassified,
          [],
          "classify each of these in roles.ts (allowlist, owner family, or owner-only built-in)",
        );

        // …and the classification is exactly one: the families never overlap the allowlist, so the
        // allowlist cannot be widened by adding a `phoenix_`-prefixed name to it by mistake.
        const scoped = names.filter((name) => classifyToolName(name) === "role-scoped");
        assert.ok(scoped.includes("read"), "the built-ins stay reachable for trusted/guest");
        assert.ok(!scoped.some((name) => name.startsWith("phoenix_")));

        // The verdicts the matrix in the review recorded, re-derived from the same registry.
        const behavior = createDefaultPhoenixConfig({
          telegramBotToken: "",
          allowedTelegramUserId: 1,
          provider: "faux",
          modelId: "faux-1",
          dataDir: config.dataDir!,
          liveDir: config.liveDir,
          stagingDir: config.stagingDir,
          workspaceDir: config.workspaceDir,
          slot: "blue",
          generation: 1,
          heartbeatIntervalMs: 1_000,
          headless: true,
        });
        const base = {
          rawPath: join(config.stagingDir, "file.txt"),
          cwd: config.stagingDir,
          stagingDir: config.stagingDir,
          workspaceDir: config.workspaceDir,
          personasDir: join(config.workspaceDir!, "personas"),
          allowedDataFiles: [],
          behavior,
        };
        const nonOwnerVerdicts = new Map<string, string | undefined>();
        for (const role of ["trusted", "guest"] as const) {
          for (const name of names) {
            const verdict = evaluateToolPermission({ ...base, role, toolName: name });
            if (role === "trusted") nonOwnerVerdicts.set(name, verdict);
            // A role-scoped name must not be refused with the *owner* message: that message is what
            // made a renamed tool look like a policy decision instead of a bug.
            if (classifyToolName(name) === "role-scoped") {
              assert.doesNotMatch(
                verdict ?? "",
                /requires role "owner"/,
                `${role} must still be judged by its own role block for \`${name}\``,
              );
            } else {
              assert.match(
                verdict ?? "",
                /requires role "owner"/,
                `${role} must be refused \`${name}\` for good`,
              );
            }
          }
        }
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
