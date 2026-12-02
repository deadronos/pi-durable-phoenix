import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  arr,
  bool,
  compile,
  int,
  lit,
  map,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
} from "@earendil-works/pi-schema";
import type { AgentConfig } from "./config.ts";
import { readJsonIfExists, writeJsonAtomic } from "./ipc.ts";
import { DESKTOP_DEFAULT_PROFILE_DIR } from "./desktop.ts";

export const UserRoleSchema = oneOf(["owner", "trusted", "guest"]);
export type UserRole = Static<typeof UserRoleSchema>;

export const ThinkingLevelSchema = oneOf([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type ThinkingLevel = Static<typeof ThinkingLevelSchema>;

export const QueueModeSchema = oneOf(["one-at-a-time", "all"]);

export const UserRuleSchema = obj({
  role: UserRoleSchema,
  persona: opt(str({ minLength: 1 })),
  maxTurns: opt(int({ minimum: 1 })),
  note: opt(str()),
});
export type UserRule = Static<typeof UserRuleSchema>;

export const McpServerConfigSchema = obj({
  enabled: bool(),
  command: str({ minLength: 1 }),
  args: opt(arr(str())),
  env: opt(map(str())),
  description: opt(str()),
  deferred: opt(bool()),
});
export type McpServerConfig = Static<typeof McpServerConfigSchema>;

export const PhoenixConfigSchema = obj({
  version: lit(1),
  model: obj({
    provider: str({ minLength: 1 }),
    modelId: str({ minLength: 1 }),
    thinkingLevel: opt(ThinkingLevelSchema),
  }),
  harness: obj({
    maxTurns: opt(int({ minimum: 1 })),
    steeringMode: QueueModeSchema,
    followUpMode: QueueModeSchema,
    retry: obj({
      enabled: bool(),
      maxRetries: int({ minimum: 0, maximum: 10 }),
      baseDelayMs: int({ minimum: 100, maximum: 60_000 }),
    }),
    compaction: obj({
      enabled: bool(),
      reserveTokens: int({ minimum: 0 }),
      keepRecentTokens: int({ minimum: 0 }),
      backgroundTokens: int({ minimum: 0 }),
      /**
       * Cap the effective context window (#104). A provider window larger than the useful context
       * means compaction never fires and every call pays the large-context price.
       */
      maxContextTokens: opt(int({ minimum: 50_000, maximum: 2_000_000 })),
    }),
  }),
  tools: obj({
    enableCodingTools: bool(),
    enableShell: bool(),
    enableCustomTools: bool(),
    bashTimeoutMs: int({ minimum: 1_000, maximum: 600_000 }),
    /** Held back until `tool_search` loads them: exact names or `prefix*` (applied at boot). */
    defer: opt(arr(str())),
    /** Never installed at all: exact names or `prefix*` (applied at boot). */
    without: opt(arr(str())),
    /** Fencing of tool output that came from outside this process (#61). */
    untrusted: opt(
      obj({
        enabled: opt(bool()),
        tools: opt(arr(str())),
        bashPatterns: opt(arr(str())),
        maxBytes: opt(int({ minimum: 1_024, maximum: 1_048_576 })),
      }),
    ),
    /** Repetition guard for identical tool calls (#70). Unset = defaults 3 / 6 / no ignores. */
    loopGuard: opt(
      obj({
        softAfter: opt(int({ minimum: 2, maximum: 50 })),
        hardAfter: opt(int({ minimum: 2, maximum: 100 })),
        ignore: opt(arr(str())),
      }),
    ),
  }),
  roles: obj({
    allowlistOnly: bool(),
    defaultRole: oneOf(["trusted", "guest"]),
    users: map(UserRuleSchema),
  }),
  personas: obj({
    defaultPersona: str({ minLength: 1 }),
    dir: opt(str({ minLength: 1 })),
  }),
  heartbeat: opt(
    obj({
      enabled: bool(),
      intervalMs: int({ minimum: 5_000, maximum: 86_400_000 }),
      deliverToTelegram: bool(),
      quietHours: opt(
        obj({
          startHour: int({ minimum: 0, maximum: 23 }),
          endHour: int({ minimum: 0, maximum: 23 }),
        }),
      ),
    }),
  ),
  decisionModel: opt(
    obj({
      enabled: bool(),
      provider: str({ minLength: 1, maxLength: 64, pattern: "^[a-zA-Z0-9_-]+$" }),
      timeoutMs: opt(int({ minimum: 1, maximum: 2000 })),
      // Below this confidence the caller's fallback wins; 0 (or absent) disables the gate (#135).
      confidenceThreshold: opt(num({ minimum: 0, maximum: 1 })),
      providers: opt(
        map(
          obj({
            baseUrl: str({ minLength: 1 }),
            model: str({ minLength: 1 }),
          }),
        ),
      ),
      hooks: opt(
        obj({
          approvalTriage: opt(bool()),
          promptRouting: opt(bool()),
          untrustedScan: opt(bool()),
          cronGate: opt(bool()),
        }),
      ),
    }),
  ),
  budget: opt(
    obj({
      enabled: bool(),
      monthlyUsd: num({ exclusiveMinimum: 0 }),
      monthlyTokens: opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
      period: opt(oneOf(["calendar-month", "monthly-reset"])),
      resetDay: opt(int({ minimum: 1, maximum: 28 })),
      timezone: opt(str({ minLength: 1 })),
      thresholds: opt(arr(num({ exclusiveMinimum: 0, maximum: 1 }), { minItems: 1, maxItems: 20 })),
      notify: opt(oneOf(["telegram", "audit", "both"])),
      hardStopUsd: opt(nullable(num({ exclusiveMinimum: 0 }))),
    }),
  ),
  plugins: opt(
    obj({
      dir: opt(str({ minLength: 1 })),
      disabled: opt(arr(str())),
    }),
  ),
  codemode: opt(
    obj({
      enabled: bool(),
      memoryLimitMb: opt(int({ minimum: 32, maximum: 2048 })),
    }),
  ),
  /** Shared headless desktop (#78). Off unless enabled: the image ships the stack either way. */
  desktop: opt(
    obj({
      enabled: bool(),
      display: opt(int({ minimum: 1, maximum: 99 })),
      geometry: opt(str()),
      persist: opt(bool()),
      profileDir: opt(str()),
      vnc: opt(
        obj({
          // Every field optional: writing `"vnc": { "password": "…" }` must not invalidate the whole
          // file (a partial edit did exactly that, and the agent silently fell back to defaults).
          enabled: opt(bool()),
          port: opt(int({ minimum: 1024, maximum: 65_535 })),
          bind: opt(str()),
          /** RFB truncates to 8 characters; set it to something you can type on a phone. */
          password: opt(str({ maxLength: 64 })),
        }),
      ),
      browser: opt(str()),
      autoStartBrowser: opt(bool()),
      screenshotMaxBytes: opt(int({ minimum: 65_536, maximum: 33_554_432 })),
      inputSettleMs: opt(int({ minimum: 0, maximum: 5_000 })),
    }),
  ),
  mcp: opt(
    obj({
      servers: map(McpServerConfigSchema),
    }),
  ),
  approvals: opt(
    obj({
      enabled: bool(),
      timeoutSeconds: int({ minimum: 5, maximum: 3600 }),
      tools: opt(arr(str())),
      bashPatterns: opt(arr(str())),
    }),
  ),
  backups: opt(
    obj({
      enabled: bool(),
      intervalHours: int({ minimum: 1, maximum: 168 }),
      retainCount: int({ minimum: 1, maximum: 90 }),
    }),
  ),
  telegram: opt(
    obj({
      liveProgress: bool(),
      progressThrottleMs: int({ minimum: 500, maximum: 30_000 }),
      /**
       * Reasoning display: "off" (default), "live" (tail in the progress line) or "final"
       * (appended to the answer). A closed set, because a typo used to pass validation and then
       * silently behave like "off" (#123).
       */
      showThinking: opt(oneOf(["off", "live", "final"])),
    }),
  ),
  sessions: opt(
    obj({
      /**
       * Session supervisor (#126). Every key is optional and resolved with
       * `resolveSessionSupervisorConfig`, because `sessions` is excluded from section-default
       * merging: a partial block must not silently disable the supervisor.
       */
      supervisor: opt(
        obj({
          enabled: opt(bool()),
          intervalMs: opt(int({ minimum: 1_000, maximum: 3_600_000 })),
          idleNudgeMs: opt(int({ minimum: 1_000, maximum: 86_400_000 })),
          idleReclaimMs: opt(int({ minimum: 1_000, maximum: 86_400_000 })),
          minNudges: opt(int({ minimum: 1, maximum: 10 })),
        }),
      ),
      retention: opt(
        obj({
          archiveAfterDays: int({ minimum: 0, maximum: 3650 }),
          deleteAfterDays: int({ minimum: 0, maximum: 3650 }),
          maxSessions: int({ minimum: 1, maximum: 100_000 }),
          keep: opt(arr(str())),
        }),
      ),
    }),
  ),
});

export type PhoenixBehaviorConfig = Static<typeof PhoenixConfigSchema>;

const phoenixConfigValidator = compile(PhoenixConfigSchema);

export function getPhoenixConfigPath(dataDir: string): string {
  return join(dataDir, "phoenix.config.json");
}

export function createDefaultPhoenixConfig(agentConfig: AgentConfig): ResolvedPhoenixConfig {
  const users: Record<string, UserRule> = {};
  if (agentConfig.allowedTelegramUserId > 0) {
    users[String(agentConfig.allowedTelegramUserId)] = {
      role: "owner",
      persona: "main",
      note: "Primary owner from ALLOWED_TELEGRAM_USER_ID",
    };
  }

  return {
    version: 1,
    model: {
      provider: agentConfig.provider,
      modelId: agentConfig.modelId,
    },
    harness: {
      steeringMode: "one-at-a-time",
      followUpMode: "one-at-a-time",
      retry: {
        enabled: true,
        maxRetries: 3,
        baseDelayMs: 1_000,
      },
      compaction: {
        enabled: true,
        reserveTokens: 16_384,
        keepRecentTokens: 20_000,
        backgroundTokens: 32_768,
        // 400k measured as the sweet spot on deepseek-v4.1-flash: below the >400k cost step
        // ($0.00351/call vs $0.00109 below 100k) while leaving room for long tool-heavy turns.
        maxContextTokens: 400_000,
      },
    },
    tools: {
      enableCodingTools: true,
      enableShell: true,
      enableCustomTools: true,
      bashTimeoutMs: 120_000,
      defer: [],
      without: [],
      loopGuard: { softAfter: 3, hardAfter: 6, ignore: [] },
      untrusted: { enabled: true },
    },
    roles: {
      allowlistOnly: true,
      defaultRole: "guest",
      users,
    },
    personas: {
      defaultPersona: "main",
      dir: agentConfig.workspaceDir
        ? join(agentConfig.workspaceDir, "personas")
        : join(agentConfig.dataDir, "personas"),
    },
    heartbeat: {
      enabled: false,
      intervalMs: 1_800_000,
      deliverToTelegram: true,
    },
    plugins: {
      dir: agentConfig.workspaceDir
        ? join(agentConfig.workspaceDir, "plugins")
        : join(agentConfig.dataDir, "plugins"),
      disabled: [],
    },
    codemode: {
      enabled: false,
      memoryLimitMb: 256,
    },
    desktop: {
      enabled: false,
      display: 99,
      geometry: "1280x800x24",
      persist: true,
      profileDir: DESKTOP_DEFAULT_PROFILE_DIR,
      vnc: { enabled: true, port: 5900, bind: "0.0.0.0" },
      browser: "chromium",
      autoStartBrowser: false,
      screenshotMaxBytes: 4 * 1024 * 1024,
      inputSettleMs: 120,
    },
    mcp: {
      servers: {},
    },
    approvals: {
      enabled: false,
      timeoutSeconds: 300,
      tools: [],
      bashPatterns: [
        "\\bgit\\s+push\\b.*--force",
        "\\brm\\s+-rf\\s+/",
        "\\bsudo\\s+(?!apt|apt-get)\\S+",
      ],
    },
    backups: {
      enabled: true,
      intervalHours: 24,
      retainCount: 7,
    },
    telegram: {
      liveProgress: true,
      progressThrottleMs: 1_500,
    },
  };
}

/**
 * Sections that may be absent entirely in the file: for these, "absent" means "use the defaults".
 *
 * Consumers used to restate their own defaults, and the ones that gated on the section existing
 * (`backups.enabled`) silently degraded to off — scheduled backups never ran for months (#57).
 *
 * Required sections are deliberately **not** in this list: a missing `model` or `harness` block is a
 * broken config and should fail validation, not be silently resurrected from defaults.
 */
const OPTIONAL_SECTIONS = [
  "tools",
  "heartbeat",
  "plugins",
  "codemode",
  "desktop",
  "mcp",
  "approvals",
  "backups",
  "telegram",
] as const;

/**
 * Sections whose absent keys must stay absent.
 *
 * `sessions` has no documented retention default, and its consumer already falls back to
 * DEFAULT_SESSION_RETENTION explicitly. Injecting one here would start pruning sessions for configs
 * that never asked for it — a behaviour change, not a fix.
 */
const EXCLUDED_SECTIONS = new Set<string>(["sessions"]);

/**
 * What `PhoenixConfigStore` actually hands out: every `opt(...)` section is present because
 * {@link mergeSectionDefaults} ran at load. Consumers can read `cfg.backups.enabled` without a
 * `?? default` that silently drifts from the documented default.
 */
export type ResolvedPhoenixConfig = PhoenixBehaviorConfig & {
  [K in (typeof OPTIONAL_SECTIONS)[number]]: NonNullable<PhoenixBehaviorConfig[K]>;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeDefaults(fileValue: unknown, defaultValue: unknown): unknown {
  // No documented default: the file's value (or its absence) stands.
  if (defaultValue === undefined) return fileValue;
  if (fileValue === undefined) return defaultValue;
  // Arrays and scalars in the file win outright — only object shape is filled in.
  if (!isPlainObject(defaultValue) || !isPlainObject(fileValue)) return fileValue;
  const merged: Record<string, unknown> = { ...fileValue };
  for (const [key, child] of Object.entries(defaultValue)) {
    merged[key] = mergeDefaults(fileValue[key], child);
  }
  return merged;
}

/**
 * Fill every documented default into the config as loaded.
 *
 * Before this, merging was limited to a hand-maintained list of top-level sections and one level of
 * nesting. That meant a **new optional key inside a required section** never reached an existing
 * `phoenix.config.json` at all: `harness.compaction.maxContextTokens` (#104) shipped, deployed, and
 * did nothing, because the live file simply had no such key and nothing filled it in. No error, no
 * warning — the default evaporated.
 *
 * So: nested objects are now merged recursively, into every present section. Absent *optional*
 * sections still come from the defaults wholesale; absent *required* sections stay absent so that
 * validation keeps failing on a genuinely broken file.
 */
export function mergeSectionDefaults(
  value: PhoenixBehaviorConfig,
  defaults: PhoenixBehaviorConfig,
): ResolvedPhoenixConfig {
  const merged: Record<string, unknown> = { ...value };
  const source = value as unknown as Record<string, unknown>;
  const base = defaults as unknown as Record<string, unknown>;
  const optional = new Set<string>(OPTIONAL_SECTIONS);
  for (const [section, defaultValue] of Object.entries(base)) {
    if (EXCLUDED_SECTIONS.has(section)) continue;
    const fromFile = source[section];
    if (fromFile === undefined) {
      if (optional.has(section) && isPlainObject(defaultValue)) merged[section] = defaultValue;
      continue;
    }
    merged[section] = mergeDefaults(fromFile, defaultValue);
  }
  return merged as unknown as ResolvedPhoenixConfig;
}

export function validatePhoenixConfig(
  raw: unknown,
): { ok: true; value: PhoenixBehaviorConfig } | { ok: false; errors: string[] } {
  const result = phoenixConfigValidator.validate(coerceCaseInsensitiveEnums(raw));
  if (!result.ok) {
    return {
      ok: false,
      errors: result.errors.map((err) => `${err.path || "<root>"}: ${err.message}`),
    };
  }
  const crossFieldErrors = crossFieldErrorsOf(result.value);
  if (crossFieldErrors.length > 0) {
    return { ok: false, errors: crossFieldErrors };
  }
  return { ok: true, value: result.value };
}

/**
 * Normalise the few closed sets whose consumer is already case- and whitespace-tolerant.
 *
 * `normalizeShowThinking()` (`runtime.ts`) trims and lowercases, so `"Live"` used to display
 * reasoning; an exact-match schema would now reject the *whole* file over it — turning a working
 * hand-edited value into a boot fallback (#146 review P2-3). Coercing here keeps the schemas exact
 * and the accepted set a superset of what used to work.
 */
function coerceCaseInsensitiveEnums(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const cfg = raw as Record<string, unknown>;
  const telegram = cfg.telegram;
  if (typeof telegram !== "object" || telegram === null) return raw;
  const thinking = (telegram as Record<string, unknown>).showThinking;
  if (typeof thinking !== "string") return raw;
  return {
    ...cfg,
    telegram: { ...telegram, showThinking: thinking.trim().toLowerCase() },
  };
}

/**
 * Constraints a per-node schema cannot express.
 *
 * `hardAfter < softAfter` is the one that bit us: `resolveLoopGuardConfig` silently floors
 * `hardAfter` at `softAfter`, so a contradictory file looked accepted while quietly ignoring half
 * of what the owner wrote (#123). Naming it is cheaper than debugging it.
 */
function crossFieldErrorsOf(cfg: PhoenixBehaviorConfig): string[] {
  const errors: string[] = [];
  for (const [id, provider] of Object.entries(cfg.decisionModel?.providers ?? {})) {
    if (!decisionProviderUrl(provider.baseUrl)) {
      errors.push(
        `decisionModel.providers.${id}.baseUrl: expected an HTTP(S) URL without credentials, query, or fragment`,
      );
    }
  }
  if (
    cfg.decisionModel?.enabled &&
    [
      cfg.decisionModel.hooks?.approvalTriage,
      cfg.decisionModel.hooks?.promptRouting,
      cfg.decisionModel.hooks?.untrustedScan,
    ].includes(true)
  ) {
    errors.push("decisionModel.hooks: only cronGate is available in this release");
  }
  if (cfg.budget?.timezone !== undefined) {
    try {
      Intl.DateTimeFormat("en", { timeZone: cfg.budget.timezone });
    } catch {
      errors.push("budget.timezone: expected a valid IANA timezone");
    }
  }
  if (cfg.budget?.period === "monthly-reset" && cfg.budget.resetDay === undefined) {
    errors.push("budget.resetDay: required when budget.period is monthly-reset");
  }
  const softAfter = cfg.tools?.loopGuard?.softAfter;
  const hardAfter = cfg.tools?.loopGuard?.hardAfter;
  if (softAfter !== undefined && hardAfter !== undefined && hardAfter < softAfter) {
    errors.push(
      `tools.loopGuard.hardAfter: ${String(hardAfter)} is below tools.loopGuard.softAfter: ${String(softAfter)}; the hard block must not fire before the soft nudge`,
    );
  }
  return errors;
}

export function resolvePersonasDir(
  behavior: PhoenixBehaviorConfig,
  agentConfig: AgentConfig,
): string {
  if (behavior.personas.dir?.trim()) {
    return resolve(behavior.personas.dir.trim());
  }
  return agentConfig.workspaceDir
    ? join(agentConfig.workspaceDir, "personas")
    : join(agentConfig.dataDir, "personas");
}

/**
 * Whether the file on disk is currently valid (#57 follow-up). A rejected config used to be a
 * `console.warn` and nothing else, so the agent kept running on defaults with no visible signal.
 */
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

function decisionProviderUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}
