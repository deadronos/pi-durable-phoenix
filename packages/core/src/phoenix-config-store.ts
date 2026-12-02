import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AgentConfig } from "./config.ts";
import { readJsonIfExists, writeJsonAtomic } from "./ipc.ts";
import {
  createDefaultPhoenixConfig,
  mergeSectionDefaults,
  type ResolvedPhoenixConfig,
} from "./phoenix-config-defaults.ts";
import { validatePhoenixConfig, type PhoenixBehaviorConfig } from "./phoenix-config-validation.ts";

export function getPhoenixConfigPath(dataDir: string): string {
  return join(dataDir, "phoenix.config.json");
}

export type ConfigHealth = {
  ok: boolean;
  errors: string[];
  checkedAt: string;
  /** What is actually in effect: the file, the built-in defaults, or the last valid values. */
  effective: "file" | "defaults" | "previous";
};

export type ConfigRejection = {
  errors: string[];
  effective: "defaults" | "previous";
};

export class PhoenixConfigStore {
  readonly configPath: string;
  private readonly agentConfig: AgentConfig;
  private readonly onRejected: ((rejection: ConfigRejection) => void) | undefined;
  private current: ResolvedPhoenixConfig;
  private lastMtimeMs = 0;
  private healthState: ConfigHealth;

  constructor(
    agentConfig: AgentConfig,
    options: { onRejected?: (rejection: ConfigRejection) => void } = {},
  ) {
    this.agentConfig = agentConfig;
    this.onRejected = options.onRejected;
    this.configPath = getPhoenixConfigPath(agentConfig.dataDir);
    this.healthState = {
      ok: true,
      errors: [],
      checkedAt: new Date().toISOString(),
      effective: "file",
    };
    this.current = this.loadOrInit();
  }

  /** Validation state of the file on disk, for `/status` and boot notices. */
  health(): ConfigHealth {
    return this.healthState;
  }

  private markRejected(errors: string[], effective: "defaults" | "previous"): void {
    this.healthState = { ok: false, errors, checkedAt: new Date().toISOString(), effective };
    this.onRejected?.({ errors, effective });
  }

  private loadOrInit(): ResolvedPhoenixConfig {
    if (!existsSync(this.configPath)) {
      const defaults = createDefaultPhoenixConfig(this.agentConfig);
      writeJsonAtomic(this.configPath, defaults);
      this.lastMtimeMs = this.readMtimeMs();
      return defaults;
    }

    const raw = readJsonIfExists<unknown>(this.configPath);
    const parsed = validatePhoenixConfig(raw);
    this.lastMtimeMs = this.readMtimeMs();

    if (parsed.ok) {
      const { config: merged, ownerAdded } = this.normalize(parsed.value);
      // Keep model in sync if model-config.json override is newer than phoenix.config.json
      const modelOverridePath = join(this.agentConfig.dataDir, "model-config.json");
      if (existsSync(modelOverridePath)) {
        const overrideMtime = statSync(modelOverridePath).mtimeMs;
        if (overrideMtime > this.lastMtimeMs) {
          const synced: ResolvedPhoenixConfig = {
            ...merged,
            model: {
              ...merged.model,
              provider: this.agentConfig.provider,
              modelId: this.agentConfig.modelId,
            },
          };
          writeJsonAtomic(this.configPath, synced);
          this.lastMtimeMs = this.readMtimeMs();
          return synced;
        }
      }
      if (ownerAdded) {
        // Explicit, at load: the derived owner rule is written once so the file shows it. `get()`
        // deliberately does not do this (#123).
        writeJsonAtomic(this.configPath, merged);
        this.lastMtimeMs = this.readMtimeMs();
      }
      return merged;
    }

    console.warn(
      `[pi-phoenix] Invalid phoenix.config.json; falling back to defaults: ${parsed.errors.join("; ")}`,
    );
    this.markRejected(parsed.errors, "defaults");
    return createDefaultPhoenixConfig(this.agentConfig);
  }

  /**
   * Validate → merge section defaults → derive the owner rule.
   *
   * **Pure**: it never touches disk. `ownerAdded` says whether the owner rule had to be
   * synthesised; the callers that legitimately persist it (`loadOrInit`, `update`) do so at their
   * own call site. It used to write here, which meant `get()` — a getter read on every config
   * access — could rewrite the live file as a side effect (#123).
   */
  private normalize(cfg: PhoenixBehaviorConfig): {
    config: ResolvedPhoenixConfig;
    ownerAdded: boolean;
  } {
    return this.withOwnerRule(
      mergeSectionDefaults(cfg, createDefaultPhoenixConfig(this.agentConfig)),
    );
  }

  private withOwnerRule(cfg: ResolvedPhoenixConfig): {
    config: ResolvedPhoenixConfig;
    ownerAdded: boolean;
  } {
    if (this.agentConfig.allowedTelegramUserId <= 0) {
      return { config: cfg, ownerAdded: false };
    }
    const ownerKey = String(this.agentConfig.allowedTelegramUserId);
    if (cfg.roles.users[ownerKey]?.role === "owner") {
      return { config: cfg, ownerAdded: false };
    }
    const updated: ResolvedPhoenixConfig = {
      ...cfg,
      roles: {
        ...cfg.roles,
        users: {
          ...cfg.roles.users,
          [ownerKey]: {
            role: "owner",
            persona: cfg.roles.users[ownerKey]?.persona ?? cfg.personas.defaultPersona,
            note: "Primary owner from ALLOWED_TELEGRAM_USER_ID",
          },
        },
      },
    };
    return { config: updated, ownerAdded: true };
  }

  private readMtimeMs(): number {
    try {
      return statSync(this.configPath).mtimeMs;
    } catch {
      return 0;
    }
  }

  /**
   * Returns the latest valid behavior config, automatically reloading from disk when modified.
   */
  get(): ResolvedPhoenixConfig {
    const mtime = this.readMtimeMs();
    if (mtime > 0 && mtime !== this.lastMtimeMs) {
      const raw = readJsonIfExists<unknown>(this.configPath);
      const parsed = validatePhoenixConfig(raw);
      this.lastMtimeMs = mtime;
      if (parsed.ok) {
        // Normalising here must stay pure: a getter that writes can rewrite the live file.
        this.current = this.normalize(parsed.value).config;
        this.healthState = {
          ok: true,
          errors: [],
          checkedAt: new Date().toISOString(),
          effective: "file",
        };
      } else {
        console.warn(
          `[pi-phoenix] Ignored invalid phoenix.config.json reload: ${parsed.errors.join("; ")}`,
        );
        this.markRejected(parsed.errors, "previous");
      }
    }
    return this.current;
  }

  /**
   * Persist a partial/full update after validating with @earendil-works/pi-schema.
   */
  update(
    updater: (prev: PhoenixBehaviorConfig) => PhoenixBehaviorConfig,
  ): { ok: true; value: ResolvedPhoenixConfig } | { ok: false; errors: string[] } {
    const candidate = updater(this.get());
    const parsed = validatePhoenixConfig(candidate);
    if (!parsed.ok) {
      return parsed;
    }
    const normalized = this.normalize(parsed.value).config;
    writeJsonAtomic(this.configPath, normalized);
    this.lastMtimeMs = this.readMtimeMs();
    this.current = normalized;
    this.healthState = {
      ok: true,
      errors: [],
      checkedAt: new Date().toISOString(),
      effective: "file",
    };
    return { ok: true, value: normalized };
  }
}
