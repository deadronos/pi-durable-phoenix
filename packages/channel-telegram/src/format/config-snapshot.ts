import { redactConfigSnapshot, redactText } from "@pi-phoenix/core";

/**
 * Render the whole config for Telegram. The file goes out verbatim otherwise: `desktop.vnc.password`
 * is ≤8 characters by design (RFB truncates), so pattern-based redaction alone lets it through.
 * Field-name scrubbing runs first, then the text patterns as a second line of defence.
 */
export function formatConfigSnapshot(config: unknown): string {
  return redactText(JSON.stringify(redactConfigSnapshot(config), null, 2));
}
