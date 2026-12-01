/**
 * Compaction thresholding (#104).
 *
 * pi-durable starts compaction when the context exceeds `contextWindow - reserveTokens`. With a
 * 1,000,000-token window and the stock 16,384 reserve, that trigger sits at ~984k — so in practice the
 * conversation grew to 343k (peak 572k) per turn and compaction fired twice in 3,350 entries. Cost
 * measured on this box: $0.00109/call below 100k, $0.00351/call above 400k, and the 8 calls that missed
 * the prompt cache entirely cost $0.067–0.086 each.
 *
 * `maxContextTokens` caps the *effective* window, which is the only lever that matters when a provider
 * advertises a window far larger than the useful context.
 */

export type CompactionSettings = {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
  backgroundTokens: number;
  /** Cap on the effective context window; unset = use the model's full window. */
  maxContextTokens?: number;
};

export type ResolvedCompaction = {
  /** Settings to hand to the harness, with `reserveTokens` widened so the trigger lands at the cap. */
  settings: CompactionSettings;
  /** Context size at which blocking compaction starts. */
  triggerTokens: number;
  /** The model's advertised window, for `/status` and the boot log. */
  contextWindow: number;
};

export function resolveCompactionSettings(
  settings: CompactionSettings,
  contextWindow: number,
): ResolvedCompaction {
  if (contextWindow <= 0) {
    // Unknown model: keep the configured numbers rather than inventing a threshold.
    return {
      settings,
      triggerTokens: Math.max(0, contextWindow - settings.reserveTokens),
      contextWindow,
    };
  }
  const cap = settings.maxContextTokens;
  const effectiveWindow = cap === undefined ? contextWindow : Math.min(contextWindow, cap);
  // Never *lower* a reserve the operator set deliberately: max() keeps an explicit larger value.
  const reserveTokens = Math.max(settings.reserveTokens, contextWindow - effectiveWindow);
  return {
    settings: { ...settings, reserveTokens },
    triggerTokens: Math.max(0, contextWindow - reserveTokens),
    contextWindow,
  };
}

function shortTokens(tokens: number): string {
  return tokens >= 1_000_000
    ? `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`
    : `${Math.round(tokens / 1_000)}k`;
}

/** `400k of 1M (reserve 600k)` — one line for `/status` and the boot log. */
export function describeCompaction(resolved: ResolvedCompaction): string {
  const short = shortTokens;
  if (!resolved.settings.enabled) return "off";
  return `${short(resolved.triggerTokens)} of ${short(resolved.contextWindow)} (reserve ${short(resolved.settings.reserveTokens)})`;
}
