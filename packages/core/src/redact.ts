/**
 * Redaction for anything that leaves the process towards a human-visible surface
 * (Telegram replies, live progress, tool output tails, error messages).
 *
 * Defence in depth, not a security boundary: pattern sets are never complete, so the
 * real control is that reasoning is off by default and nothing new is persisted.
 *
 * Apply before truncation — truncating first can split a secret so no pattern matches
 * the remainder.
 */

export interface RedactionResult {
  text: string;
  /** Number of distinct spans replaced. */
  hits: number;
}

interface SecretPattern {
  label: string;
  regex: RegExp;
  /** Replace the whole match, or only the captured group. */
  group?: number;
}

function mask(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 8) return "[redacted]";
  const head = trimmed.slice(0, 4);
  const tail = trimmed.slice(-4);
  return `[redacted:${head}…${tail}]`;
}

const PATTERNS: readonly SecretPattern[] = [
  // Provider / platform token formats
  { label: "github", regex: /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { label: "openai", regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { label: "opencode", regex: /\boc_[A-Za-z0-9_-]{16,}\b/g },
  { label: "slack", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { label: "aws", regex: /\b(?:AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16})\b/g },
  { label: "google", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { label: "tailscale", regex: /\btskey-[A-Za-z0-9-]{10,}\b/g },
  { label: "anthropic", regex: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
  {
    label: "telegram-bot-token",
    regex: /\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g,
  },
  // JWT
  {
    label: "jwt",
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  // Credentials embedded in URLs: scheme://user:pass@host
  {
    label: "url-credentials",
    regex: /\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)([^\s/@]+)(@)/gi,
    group: 2,
  },
  // Authorization headers
  { label: "bearer", regex: /\b(Bearer\s+)([A-Za-z0-9._~+/-]{12,}=*)/g, group: 2 },
  // PEM private keys
  {
    label: "private-key",
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  // Assignment-shaped secrets: KEY=value / "TOKEN": "value"
  {
    label: "assignment",
    regex:
      /\b([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL)[A-Za-z0-9_]*)(["']?\s*[=:]\s*["']?)(?!\[redacted)([^\s"',;]{8,})/gi,
    group: 3,
  },
];

function applyPattern(text: string, pattern: SecretPattern): { text: string; hits: number } {
  let hits = 0;
  const replaced = text.replace(pattern.regex, (...args: unknown[]) => {
    const whole = args[0];
    if (typeof whole !== "string") return String(whole);
    const target = pattern.group === undefined ? whole : args[pattern.group];
    if (typeof target !== "string" || target.length === 0) return whole;
    const masked = mask(target);
    if (masked === target) return whole;
    hits += 1;
    return pattern.group === undefined ? masked : whole.replace(target, masked);
  });
  return { text: replaced, hits };
}

/**
 * Replace recognisable secrets with `[redacted:head…tail]` so output stays debuggable.
 * Idempotent: running it twice replaces nothing new.
 */
export function redactSecrets(input: string): RedactionResult {
  if (input === "") return { text: "", hits: 0 };
  let text = input;
  let hits = 0;
  for (const pattern of PATTERNS) {
    const result = applyPattern(text, pattern);
    text = result.text;
    hits += result.hits;
  }
  return { text, hits };
}

/** Convenience wrapper for call sites that only need the text. */
export function redactText(input: string): string {
  return redactSecrets(input).text;
}

/** Redact, then clamp to a channel limit (never the other way round). */
export function redactAndClamp(input: string, maxChars: number): string {
  const redacted = redactSecrets(input).text;
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, Math.max(0, maxChars - 1))}…`;
}
