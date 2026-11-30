import type { ThinkingLevel } from "./phoenix-config.ts";

/** Effective thinking level plus the evidence used to pick it. */
export type ThinkingResolution = {
  requested: ThinkingLevel;
  effective: ThinkingLevel;
  supported: ThinkingLevel[];
  /** True when the requested level is not supported by the selected model. */
  clamped: boolean;
};

/** Ascending strength, mirroring pi-ai's `MODEL_THINKING_LEVELS`. */
const ORDER: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * Pick a level the model actually supports.
 *
 * Pi AI exposes the ground truth — `model.reasoning` and `model.thinkingLevelMap` (a `null`
 * entry marks a level unsupported) — through `getSupportedThinkingLevels()` /
 * `clampThinkingLevel()`. This mirrors the clamp rule (prefer the next stronger level, then the
 * next weaker one, finally "off") so Phoenix can *report* what happened instead of silently
 * accepting a value the provider will ignore.
 */
export function resolveThinkingLevel(
  requested: ThinkingLevel | undefined,
  supported: readonly ThinkingLevel[],
  fallback: ThinkingLevel = "off",
): ThinkingResolution {
  const desired = requested ?? fallback;
  const available = supported.length === 0 ? [fallback] : [...supported];
  if (available.includes(desired)) {
    return { requested: desired, effective: desired, supported: available, clamped: false };
  }
  const requestedIndex = ORDER.indexOf(desired);
  if (requestedIndex !== -1) {
    for (let i = requestedIndex; i < ORDER.length; i += 1) {
      const candidate = ORDER[i];
      if (candidate !== undefined && available.includes(candidate)) {
        return { requested: desired, effective: candidate, supported: available, clamped: true };
      }
    }
    for (let i = requestedIndex; i >= 0; i -= 1) {
      const candidate = ORDER[i];
      if (candidate !== undefined && available.includes(candidate)) {
        return { requested: desired, effective: candidate, supported: available, clamped: true };
      }
    }
  }
  const first = available[0] ?? fallback;
  return { requested: desired, effective: first, supported: available, clamped: true };
}

/** Human-readable one-liner for `/status` and logs. */
export function describeThinking(resolution: ThinkingResolution): string {
  const supported = resolution.supported.join("/");
  return resolution.clamped
    ? `${resolution.effective} (requested ${resolution.requested}; model supports ${supported})`
    : `${resolution.effective} (model supports ${supported})`;
}
