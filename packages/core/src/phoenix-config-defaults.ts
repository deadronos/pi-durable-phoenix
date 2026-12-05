import { join, resolve } from "node:path";
import type { AgentConfig } from "./config.ts";
import { DESKTOP_DEFAULT_PROFILE_DIR } from "./desktop.ts";
import type { PhoenixBehaviorConfig, UserRule } from "./phoenix-config-validation.ts";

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
      startOnBoot: false,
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
