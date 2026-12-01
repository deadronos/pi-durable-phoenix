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

/**
 * Short secrets get no hint at all: revealing 4+4 of a 9–12 character secret is most of it.
 * Only long tokens are worth a head/tail fragment for debugging.
 */
const MASK_HINT_MIN_LENGTH = 16;

function mask(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length < MASK_HINT_MIN_LENGTH) return "[redacted]";
  const head = trimmed.slice(0, 4);
  const tail = trimmed.slice(-4);
  return `[redacted:${head}…${tail}]`;
}

const PATTERNS: readonly SecretPattern[] = [
  // Provider / platform token formats. `anthropic` must run before `openai`: `sk-ant-…` is a
  // substring match of the openai shape, which used to swallow it (and made it dead code).
  { label: "github", regex: /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { label: "anthropic", regex: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
  { label: "openai", regex: /\bsk-(?!ant-)[A-Za-z0-9_-]{16,}\b/g },
  { label: "opencode", regex: /\boc_[A-Za-z0-9_-]{16,}\b/g },
  { label: "slack", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { label: "aws", regex: /\b(?:AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16})\b/g },
  { label: "google", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { label: "tailscale", regex: /\btskey-[A-Za-z0-9-]{10,}\b/g },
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
  // PEM private keys. The body may not contain another BEGIN header and is length bounded, so a
  // wall of unclosed `-----BEGIN … PRIVATE KEY-----` lines cannot trigger quadratic backtracking
  // (each attempt fails at the next header instead of scanning every END candidate).
  {
    label: "private-key",
    regex:
      /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----(?:(?!-----BEGIN )[\s\S]){0,100000}?-----END [A-Z ]{0,40}PRIVATE KEY-----/g,
  },
  // The bound above means a *larger* body would not match at all, leaving the key readable. This
  // fallback masks everything from an unmatched header to the end of the text: uncontrolled
  // exposure is the one outcome a redactor must not have.
  {
    label: "private-key-unterminated",
    regex: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*/g,
  },
  // Assignment-shaped secrets: KEY=value / "TOKEN": "value"
  {
    label: "assignment",
    regex:
      /\b([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL)[A-Za-z0-9_]*)(["']?\s*[=:]\s*["']?)(?!\[redacted)([^\s"',;]{8,})/gi,
    group: 3,
  },
];

/** Same pattern with the `d` flag so matches carry their offsets. */
function withIndices(regex: RegExp): RegExp {
  return regex.flags.includes("d") ? regex : new RegExp(regex.source, `${regex.flags}d`);
}

/**
 * Replace only the exact span that matched (or matched the capture group) and rebuild the string
 * from slices. The previous `whole.replace(target, masked)` masked the *first occurrence* of the
 * target inside the whole match, so `https://secret123:secret123@host` redacted the username and
 * left the password readable.
 */
function applyPattern(text: string, pattern: SecretPattern): { text: string; hits: number } {
  let hits = 0;
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(withIndices(pattern.regex))) {
    const span = pattern.group === undefined ? match.indices?.[0] : match.indices?.[pattern.group];
    if (span === undefined) continue;
    const [start, end] = span;
    if (start < cursor || end <= start) continue;
    const secret = text.slice(start, end);
    const masked = mask(secret);
    if (masked === secret) continue;
    out += text.slice(cursor, start) + masked;
    cursor = end;
    hits += 1;
  }
  if (hits === 0) return { text, hits: 0 };
  return { text: out + text.slice(cursor), hits };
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

/**
 * Words that name a credential. Compared against whole name segments, never as a substring:
 * `harness.compaction.reserveTokens` is a number, not a secret, and hiding it makes `/config`
 * useless for the tuning knobs it exists to show.
 */
const CREDENTIAL_WORDS = new Set([
  "password",
  "passwd",
  "passphrase",
  "secret",
  "token",
  "apikey",
  "privatekey",
  "credential",
  "credentials",
]);

const CONFIG_SECRET_PLACEHOLDER = "[redacted]";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `vncPassword` → [vnc, password]; `NOTION_TOKEN` → [notion, token]. */
function keySegments(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.toLowerCase());
}

/**
 * A key names a credential when the *whole* name is one (`apiKey`, `private_key`) or when its last
 * segment is (`vncPassword`, `client_secret`, `NOTION_TOKEN`). A trailing `tokens`/`Tokens` is a
 * count (`reserveTokens`, `maxContextTokens`), not a credential.
 */
export function isCredentialKeyName(key: string): boolean {
  const parts = keySegments(key);
  const last = parts.at(-1);
  if (last === undefined) return false;
  if (CREDENTIAL_WORDS.has(parts.join(""))) return true;
  return last !== "tokens" && CREDENTIAL_WORDS.has(last);
}

function scrubConfigValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => scrubConfigValue(item));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "env" && isPlainObject(child)) {
      // MCP server env maps: every string value is a credential by definition; numbers and
      // booleans (a port, a debug flag) stay readable.
      out[key] = Object.fromEntries(
        Object.entries(child).map(([name, entry]) => [
          name,
          typeof entry === "string" ? CONFIG_SECRET_PLACEHOLDER : entry,
        ]),
      );
      continue;
    }
    // Credentials are strings. A number or boolean under a credential-sounding name is a knob
    // (`maxTokens: 4096`), so scrubbing by key alone would hide real configuration.
    if (typeof child === "string" && isCredentialKeyName(key)) {
      out[key] = CONFIG_SECRET_PLACEHOLDER;
      continue;
    }
    out[key] = scrubConfigValue(child);
  }
  return out;
}

/**
 * Return a copy of a config-shaped value with credential-bearing fields replaced by
 * `[redacted]`, whatever their length. Used by `/config`, which prints the whole file.
 */
export function redactConfigSnapshot<T>(config: T): T {
  return scrubConfigValue(config) as T;
}
