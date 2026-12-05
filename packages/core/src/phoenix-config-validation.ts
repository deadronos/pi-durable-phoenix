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
import {
  isLoopGuardThresholdOrderValid,
  TELEGRAM_THINKING_DISPLAY_VALUES,
} from "./phoenix-config-rules.ts";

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
      startOnBoot: opt(bool()),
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
      showThinking: opt(oneOf(TELEGRAM_THINKING_DISPLAY_VALUES)),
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
  if (
    softAfter !== undefined &&
    hardAfter !== undefined &&
    !isLoopGuardThresholdOrderValid(softAfter, hardAfter)
  ) {
    errors.push(
      `tools.loopGuard.hardAfter: ${String(hardAfter)} is below tools.loopGuard.softAfter: ${String(softAfter)}; the hard block must not fire before the soft nudge`,
    );
  }
  return errors;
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
