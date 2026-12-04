import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
function buildDefaults(): PhoenixBehaviorConfig {
  return createDefaultPhoenixConfig({
    dataDir: "/tmp/x/data",
    workspaceDir: "/tmp/x/workspace",
    allowedTelegramUserId: 0,
    provider: "test",
    modelId: "test-model",
  } as Parameters<typeof createDefaultPhoenixConfig>[0]);
}

import {
  createDefaultPhoenixConfig,
  loadAgentConfig,
  mergeSectionDefaults,
  type PhoenixBehaviorConfig,
  PhoenixConfigStore,
  resolveDesktopConfig,
  validatePhoenixConfig,
} from "@pi-phoenix/core";

function tempConfigDir(): { dir: string; dataDir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-config-merge-"));
  const dataDir = join(dir, "runtime", "data");
  return { dir, dataDir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("section defaults at load (#57)", () => {
  it("enables scheduled backups for a valid-but-partial config file", () => {
    // This is the exact bug: the file is valid, it simply has no `backups` section, and the
    // scheduler gated on `cfg?.enabled` so it never ran — for months, silently.
    const t = tempConfigDir();
    try {
      const store = new PhoenixConfigStore({
        dataDir: t.dataDir,
        workspaceDir: join(t.dir, "workspace"),
        allowedTelegramUserId: 0,
        provider: "test",
        modelId: "test-model",
      } as Parameters<typeof createDefaultPhoenixConfig>[0]);
      const defaults = createDefaultPhoenixConfig({
        dataDir: t.dataDir,
        workspaceDir: join(t.dir, "workspace"),
        allowedTelegramUserId: 0,
        provider: "test",
        modelId: "test-model",
      } as Parameters<typeof createDefaultPhoenixConfig>[0]);
      // Write a config that is valid but omits every optional section.
      const partial = {
        version: 1,
        model: defaults.model,
        harness: defaults.harness,
        tools: defaults.tools,
        roles: defaults.roles,
        personas: defaults.personas,
      };
      writeFileSync(store.configPath, `${JSON.stringify(partial, null, 2)}\n`, "utf8");

      const loaded = store.get();
      assert.equal(loaded.backups.enabled, true, "the scheduler must see enabled: true");
      assert.equal(loaded.backups.intervalHours, 24);
      assert.equal(loaded.backups.retainCount, 7);
      assert.equal(loaded.telegram.progressThrottleMs, 1_500);
      assert.equal(loaded.tools.untrusted?.enabled, true);
    } finally {
      t.cleanup();
    }
  });

  it("lets the file win over the defaults, including nested sections", () => {
    const defaults = createDefaultPhoenixConfig({
      dataDir: "/tmp/x/data",
      workspaceDir: "/tmp/x/workspace",
      allowedTelegramUserId: 0,
      provider: "test",
      modelId: "test-model",
    } as Parameters<typeof createDefaultPhoenixConfig>[0]);
    const merged = mergeSectionDefaults(
      {
        ...defaults,
        backups: { enabled: false, intervalHours: 6, retainCount: 3 },
        desktop: { enabled: true, persist: false },
        tools: { ...defaults.tools, untrusted: { enabled: false } },
      } as PhoenixBehaviorConfig,
      defaults,
    );
    assert.equal(merged.backups.enabled, false, "an explicit off stays off");
    assert.equal(merged.backups.intervalHours, 6);
    assert.equal(merged.desktop.enabled, true);
    assert.equal(merged.desktop.persist, false);
    assert.equal(merged.desktop.geometry, "1280x800x24", "unspecified fields still get defaults");
    assert.equal(merged.tools.untrusted?.enabled, false, "nested object merges, file wins");
    assert.equal(merged.tools.loopGuard?.softAfter, 3, "nested defaults fill the gaps");
  });

  it("accepts a partial nested section without invalidating the whole file", () => {
    // The owner wrote `"vnc": { "password": "Alberich" }` and the entire config was rejected because
    // `vnc.enabled` was required. Every nested field whose consumer resolves a default is optional now.
    const defaults = createDefaultPhoenixConfig({
      dataDir: "/tmp/x/data",
      workspaceDir: "/tmp/x/workspace",
      allowedTelegramUserId: 0,
      provider: "test",
      modelId: "test-model",
    } as Parameters<typeof createDefaultPhoenixConfig>[0]);
    const partial = {
      version: 1,
      model: { provider: "p", modelId: "m" },
      harness: defaults.harness,
      tools: {
        enableCodingTools: true,
        enableShell: true,
        enableCustomTools: true,
        bashTimeoutMs: 1000,
        untrusted: {},
        loopGuard: {},
      },
      roles: { allowlistOnly: true, defaultRole: "guest", users: {} },
      personas: { defaultPersona: "main" },
      desktop: { enabled: true, vnc: { password: "Alberich" } },
    };
    const result = validatePhoenixConfig(partial);
    assert.equal(result.ok, true, result.ok ? "" : result.errors.join("; "));
    const resolved = resolveDesktopConfig(partial.desktop);
    assert.equal(resolved.vnc.password, "Alberich");
    assert.equal(resolved.vnc.enabled, true, "an omitted enabled still means enabled");
    assert.equal(resolved.vnc.port, 5900);
  });

  it("reports health and fires the rejection hook for an invalid file", () => {
    const t = tempConfigDir();
    const rejections: Array<{ errors: string[]; effective: string }> = [];
    try {
      const agentConfig = {
        dataDir: t.dataDir,
        workspaceDir: join(t.dir, "workspace"),
        allowedTelegramUserId: 0,
        provider: "test",
        modelId: "test-model",
      } as Parameters<typeof createDefaultPhoenixConfig>[0];
      const store = new PhoenixConfigStore(agentConfig, {
        onRejected: (rejection) => rejections.push(rejection),
      });
      assert.equal(store.health().ok, true);

      // A syntactically valid file with a wrong type: the classic hand-edit mistake.
      writeFileSync(
        store.configPath,
        `${JSON.stringify({ ...createDefaultPhoenixConfig(agentConfig), roles: "owner" }, null, 2)}\n`,
        "utf8",
      );
      const reloaded = store.get();
      const health = store.health();
      assert.equal(health.ok, false);
      assert.equal(health.effective, "previous", "an invalid reload keeps the last valid values");
      assert.ok(health.errors.length > 0);
      assert.equal(reloaded.model.modelId, "test-model", "the previous config is still in effect");
      assert.equal(rejections.length, 1);
      assert.equal(rejections[0]?.effective, "previous");

      // Fixing the file clears the state.
      writeFileSync(
        store.configPath,
        `${JSON.stringify(createDefaultPhoenixConfig(agentConfig), null, 2)}\n`,
        "utf8",
      );
      store.get();
      assert.equal(store.health().ok, true);
      assert.deepEqual(store.health().errors, []);
    } finally {
      t.cleanup();
    }
  });

  it("does not invent a sessions retention default", () => {
    // Injecting one would start pruning sessions for configs that never asked for it.
    const defaults = createDefaultPhoenixConfig({
      dataDir: "/tmp/x/data",
      workspaceDir: "/tmp/x/workspace",
      allowedTelegramUserId: 0,
      provider: "test",
      modelId: "test-model",
    } as Parameters<typeof createDefaultPhoenixConfig>[0]);
    const merged = mergeSectionDefaults(defaults, defaults);
    assert.equal(merged.sessions, undefined);
  });
});

describe("nested defaults inside required sections (#104)", () => {
  it("fills a new optional key inside `harness` — the cap that silently did nothing", () => {
    // Shipped, deployed, and inert: the live file had the four old compaction keys and no
    // `maxContextTokens`, and `harness` is required, so nothing filled the gap.
    const base = buildDefaults();
    const partial = {
      ...base,
      harness: {
        ...base.harness,
        compaction: {
          enabled: true,
          reserveTokens: 16_384,
          keepRecentTokens: 20_000,
          backgroundTokens: 32_768,
        },
      },
    } as PhoenixBehaviorConfig;

    const merged = mergeSectionDefaults(partial, base);
    assert.equal(merged.harness.compaction.maxContextTokens, 400_000);
    assert.equal(merged.harness.compaction.reserveTokens, 16_384, "the file's value is untouched");
  });

  it("merges three levels deep but keeps arrays and scalars from the file", () => {
    const base = buildDefaults();
    const partial = {
      ...base,
      desktop: { enabled: true, vnc: { port: 5901 } },
      tools: { ...base.tools, loopGuard: { softAfter: 9, ignore: ["x"] } },
    } as unknown as PhoenixBehaviorConfig;

    const merged = mergeSectionDefaults(partial, base);
    assert.equal(merged.desktop.vnc?.port, 5901, "explicit value wins");
    assert.equal(merged.desktop.vnc?.bind, "0.0.0.0", "sibling default is filled in");
    assert.deepEqual(merged.tools.loopGuard?.ignore, ["x"], "arrays are replaced, not merged");
    assert.equal(merged.tools.loopGuard?.softAfter, 9, "explicit value wins");
    assert.equal(merged.tools.loopGuard?.hardAfter, 6, "sibling default is filled in");
  });

  it("leaves `sessions` alone even though a default could be invented", () => {
    const base = buildDefaults();
    const partial = { ...base } as PhoenixBehaviorConfig;
    delete (partial as unknown as Record<string, unknown>).sessions;
    const merged = mergeSectionDefaults(partial, base);
    assert.equal(
      (merged as unknown as Record<string, unknown>).sessions,
      undefined,
      "injecting retention would start deleting sessions nobody asked to delete",
    );
  });

  it("does not resurrect a missing required section", () => {
    const base = buildDefaults();
    const partial = { ...base } as PhoenixBehaviorConfig;
    delete (partial as unknown as Record<string, unknown>).harness;
    const merged = mergeSectionDefaults(partial, base);
    assert.equal(
      (merged as unknown as Record<string, unknown>).harness,
      undefined,
      "a broken config must still fail validation, not be patched over",
    );
  });
});

describe("config strictness (#123)", () => {
  it("rejects an unknown telegram.showThinking value instead of behaving like off", () => {
    const config = buildDefaults();
    for (const showThinking of ["sometimes", ["off"]]) {
      const result = validatePhoenixConfig({
        ...config,
        telegram: { ...config.telegram, showThinking },
      });
      assert.equal(result.ok, false, `${JSON.stringify(showThinking)} must be rejected`);
      assert.match(result.ok ? "" : result.errors.join("; "), /showThinking/);
    }
  });

  it("accepts a hand-edited showThinking that only differs in case or whitespace", () => {
    // #146 review P2-3: `normalizeShowThinking()` trims and lowercases, so `"Live"` used to work;
    // an exact-match schema must not turn a working value into a whole-file rejection.
    for (const value of ["Live", " OFF ", "Final"]) {
      const base = buildDefaults();
      const result = validatePhoenixConfig({
        ...base,
        telegram: { ...base.telegram, showThinking: value },
      });
      assert.equal(result.ok, true, `${value}: ${result.ok ? "" : result.errors.join("; ")}`);
      if (result.ok) {
        assert.equal(result.value.telegram?.showThinking, value.trim().toLowerCase());
      }
    }
  });

  it("accepts every documented showThinking value", () => {
    for (const value of ["off", "live", "final"] as const) {
      const config = buildDefaults();
      const result = validatePhoenixConfig({
        ...config,
        telegram: { ...config.telegram, showThinking: value },
      });
      assert.equal(result.ok, true, result.ok ? "" : result.errors.join("; "));
    }
  });

  it("rejects loopGuard.hardAfter below softAfter, and accepts equality", () => {
    const config = buildDefaults();
    const contradictory = validatePhoenixConfig({
      ...config,
      tools: { ...config.tools, loopGuard: { softAfter: 6, hardAfter: 4 } },
    });
    assert.equal(contradictory.ok, false, "a hard block before the soft nudge is a contradiction");
    assert.match(
      contradictory.ok ? "" : contradictory.errors.join("; "),
      /hardAfter: 4 is below tools\.loopGuard\.softAfter: 6/,
    );

    const equal = validatePhoenixConfig({
      ...config,
      tools: { ...config.tools, loopGuard: { softAfter: 4, hardAfter: 4 } },
    });
    assert.equal(equal.ok, true, equal.ok ? "" : equal.errors.join("; "));
  });

  it("persists the derived owner rule at load, and get() leaves the file untouched", () => {
    const t = tempConfigDir();
    try {
      const agentConfig = {
        dataDir: t.dataDir,
        workspaceDir: join(t.dir, "workspace"),
        allowedTelegramUserId: 42,
        provider: "test",
        modelId: "test-model",
      } as Parameters<typeof createDefaultPhoenixConfig>[0];
      const store = new PhoenixConfigStore(agentConfig);

      const defaults = createDefaultPhoenixConfig(agentConfig);
      const withoutOwner = {
        ...defaults,
        roles: { ...defaults.roles, users: {} },
      };
      writeFileSync(store.configPath, `${JSON.stringify(withoutOwner, null, 2)}\n`, "utf8");
      // A distinctive, clearly-past mtime: any write would replace it.
      const sentinel = new Date(1_000_000);
      utimesSync(store.configPath, sentinel, sentinel);
      const beforeContent = readFileSync(store.configPath, "utf8");
      const beforeMtime = statSync(store.configPath).mtimeMs;

      const loaded = store.get();
      assert.equal(
        loaded.roles.users["42"]?.role,
        "owner",
        "the owner rule is still derived in memory",
      );
      assert.equal(readFileSync(store.configPath, "utf8"), beforeContent, "get() wrote content");
      assert.equal(statSync(store.configPath).mtimeMs, beforeMtime, "get() rewrote the file");
    } finally {
      t.cleanup();
    }
  });
});

describe("decision model config (#135)", () => {
  it("accepts a confidence threshold within 0..1 and rejects anything outside", () => {
    const base = buildDefaults();
    for (const value of [0, 0.6, 1]) {
      const result = validatePhoenixConfig({
        ...base,
        decisionModel: {
          enabled: false,
          provider: "kev",
          providers: { kev: { baseUrl: "http://host.docker.internal:8009", model: "kev-latest" } },
          confidenceThreshold: value,
        },
      });
      assert.equal(
        result.ok,
        true,
        `${String(value)}: ${result.ok ? "" : result.errors.join("; ")}`,
      );
      if (result.ok) assert.equal(result.value.decisionModel?.confidenceThreshold, value);
    }
    for (const value of [-0.1, 1.5]) {
      const result = validatePhoenixConfig({
        ...base,
        decisionModel: { enabled: false, provider: "kev", confidenceThreshold: value },
      });
      assert.equal(result.ok, false, `${String(value)} must be rejected`);
      assert.match(result.ok ? "" : result.errors.join("; "), /confidenceThreshold/);
    }
  });

  it("leaves an absent section undefined, which the consumer reads as disabled", () => {
    // #154's contract: no defaults are merged into `decisionModel`, so the single gate that matters
    // is `config?.enabled !== true`. Pin both halves so a future default cannot silently enable it.
    const t = tempConfigDir();
    try {
      const store = new PhoenixConfigStore({
        dataDir: t.dataDir,
        workspaceDir: join(t.dir, "workspace"),
        allowedTelegramUserId: 0,
        provider: "test",
        modelId: "test-model",
      } as Parameters<typeof createDefaultPhoenixConfig>[0]);
      const defaults = buildDefaults();
      writeFileSync(
        store.configPath,
        `${JSON.stringify(
          {
            version: 1,
            model: defaults.model,
            harness: defaults.harness,
            tools: defaults.tools,
            roles: defaults.roles,
            personas: defaults.personas,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      const loaded = store.get();
      assert.equal(loaded.decisionModel, undefined);
      // Re-read through a widened view: the assertion above narrows the property to `undefined`.
      const consumerView = loaded as {
        decisionModel?: { enabled?: boolean; confidenceThreshold?: number };
      };
      assert.notEqual(consumerView.decisionModel?.enabled, true);
      assert.equal(consumerView.decisionModel?.confidenceThreshold ?? 0, 0, "gate off by default");
    } finally {
      t.cleanup();
    }
  });
});

describe("loadAgentConfig env isolation (#248)", () => {
  it("does not mutate global process.env via .env when a custom env object is passed", () => {
    const t = tempConfigDir();
    const prevCwd = process.cwd();
    const envVar = "PHOENIX_TEST_CUSTOM_ENV_248";
    const prevValue = process.env[envVar];
    try {
      mkdirSync(t.dataDir, { recursive: true });
      writeFileSync(join(t.dir, ".env"), `${envVar}=should_not_leak\n`, "utf8");
      delete process.env[envVar];
      process.chdir(t.dir);

      const customEnv: NodeJS.ProcessEnv = {
        PHOENIX_HEADLESS: "1",
        PHOENIX_DATA_DIR: t.dataDir,
        OPENCODE_API_KEY: "sk-test-custom-env-248",
      };
      const cfg = loadAgentConfig(customEnv);
      assert.equal(cfg.headless, true);
      assert.equal(process.env[envVar], undefined);
      assert.equal(customEnv[envVar], undefined);
    } finally {
      process.chdir(prevCwd);
      if (prevValue === undefined) {
        delete process.env[envVar];
      } else {
        process.env[envVar] = prevValue;
      }
      t.cleanup();
    }
  });

  it("loads .env into process.env when called with default process.env", () => {
    const t = tempConfigDir();
    const prevCwd = process.cwd();
    const keys = [
      "PHOENIX_TEST_DEFAULT_ENV_248",
      "PHOENIX_HEADLESS",
      "PHOENIX_DATA_DIR",
      "OPENCODE_API_KEY",
    ] as const;
    const prevValues = new Map<string, string | undefined>(
      keys.map((key) => [key, process.env[key]]),
    );
    try {
      mkdirSync(t.dataDir, { recursive: true });
      writeFileSync(
        join(t.dir, ".env"),
        [
          "PHOENIX_TEST_DEFAULT_ENV_248=loaded_from_dotenv",
          "PHOENIX_HEADLESS=1",
          `PHOENIX_DATA_DIR=${t.dataDir}`,
          "OPENCODE_API_KEY=sk-test-default-env-248",
        ].join("\n") + "\n",
        "utf8",
      );
      for (const key of keys) {
        delete process.env[key];
      }
      process.chdir(t.dir);

      const cfg = loadAgentConfig();
      assert.equal(cfg.headless, true);
      assert.equal(process.env.PHOENIX_TEST_DEFAULT_ENV_248, "loaded_from_dotenv");
    } finally {
      process.chdir(prevCwd);
      for (const [key, value] of prevValues) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      t.cleanup();
    }
  });
});
