/** Shared closed values and ordering rule for config validation at both process boundaries. */
export const TELEGRAM_THINKING_DISPLAY_VALUES = ["off", "live", "final"] as const;
export type TelegramThinkingDisplay = (typeof TELEGRAM_THINKING_DISPLAY_VALUES)[number];

export function isTelegramThinkingDisplayValue(value: unknown): value is TelegramThinkingDisplay {
  return (
    typeof value === "string" &&
    (TELEGRAM_THINKING_DISPLAY_VALUES as readonly string[]).includes(value)
  );
}

export function isLoopGuardThresholdOrderValid(softAfter: number, hardAfter: number): boolean {
  return hardAfter >= softAfter;
}
