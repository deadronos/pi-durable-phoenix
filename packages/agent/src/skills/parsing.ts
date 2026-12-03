import { redactText } from "@pi-phoenix/core";

export const ENTRYPOINT_NAMES = ["skill.ts", "skill.mts", "skill.mjs", "skill.js"] as const;
export const DEFAULT_MINIMUM_DISTINCT_TOOLS = 3;
export const SKILL_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const VERIFICATION_PATTERN =
  /\b(?:verified|verification complete|checks?\s+(?:pass|passed)|tests?\s+(?:pass|passed)|successfully\s+verified)\b/i;

export function validateSkillName(name: string): string {
  const normalized = name.trim();
  if (!SKILL_NAME_PATTERN.test(normalized)) {
    throw new Error(
      `Invalid skill name "${name}". Use 1-64 lowercase letters, digits, and single hyphens.`,
    );
  }
  return normalized;
}

export function validateDraftId(id: string): string {
  const normalized = id.trim();
  if (!SKILL_NAME_PATTERN.test(normalized)) {
    throw new Error("Invalid skill draft id.");
  }
  return normalized;
}

export function redactDraftText(input: string): string {
  return redactText(input)
    .replaceAll(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted-email]")
    .replaceAll(/\b(?:\+?\d[\d ().-]{8,}\d)\b/g, "[redacted-phone]")
    .replaceAll(/\b\d{3}-\d{2}-\d{4}\b/g, "[redacted-ssn]")
    .replaceAll(
      /\b(cookie|set-cookie|sessionid|authorization)(["']?\s*[:=]\s*["']?)([^\s;,}"']+)/gi,
      "$1$2[redacted-header]",
    )
    .replaceAll(/(?:\/home\/|\/Users\/)[^\s"'`]+/g, "[redacted-path]");
}

/**
 * Bounds for one captured draft (#218). A capturer must never paste megabytes of a single command
 * or a whole file into a skill file: every omission is marked, so the reader knows what is missing.
 */
export const DRAFT_STRING_CHARS = 160;
export const DRAFT_ARRAY_ITEMS = 8;
export const DRAFT_DEPTH = 6;
export const DRAFT_STEP_CHARS = 1_600;
export const DRAFT_GOAL_CHARS = 400;
export const DRAFT_ERROR_CHARS = 400;
export const DRAFT_VERIFICATION_CHARS = 600;

/** Commands worth citing as the step that proved the turn: tests, typechecks, lint, CI, probes. */
export const VERIFICATION_COMMAND_PATTERN =
  /\b(?:pnpm\s+(?:test|check|docs:check|typecheck|lint|build)|node\s+--test|tsc\s+--noEmit|oxlint|gh\s+run\s+(?:list|view|watch)|curl\s+-\S*f)/;

/** Truncate with an explicit omission marker, e.g. `abc…[4812 chars]`. */
export function truncateWithMarker(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…[${String(text.length - maxChars)} chars]`;
}

/**
 * True when a tool call actually carried arguments. `{}` and non-objects are argument-free steps:
 * they say nothing a future reader can act on, and #218 is precisely that complaint.
 */
export function hasDraftArguments(raw: unknown): boolean {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
  return Object.keys(raw as Record<string, unknown>).length > 0;
}

/** Redact (never truncate) a string value, then bound it for embedding into a skill file. */
function boundedDraftValue(value: unknown, depth: number): unknown {
  if (typeof value === "string")
    return truncateWithMarker(redactDraftText(value), DRAFT_STRING_CHARS);
  if (Array.isArray(value)) {
    if (depth >= DRAFT_DEPTH) return "[depth limit]";
    const kept = value
      .slice(0, DRAFT_ARRAY_ITEMS)
      .map((item) => boundedDraftValue(item, depth + 1));
    const dropped = value.length - kept.length;
    if (dropped > 0) kept.push(`…[${String(dropped)} more items]`);
    return kept;
  }
  if (value !== null && typeof value === "object") {
    if (depth >= DRAFT_DEPTH) return "[depth limit]";
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = boundedDraftValue(entry, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * The concrete arguments of one step, redacted, bounded and bounded again as a whole.
 * Returns "" when the call carried no arguments at all.
 *
 * Order matters: redact a string *before* clamping it, because truncating first can split a secret
 * so no pattern matches the remainder (`packages/core/src/redact.ts`).
 */
export function renderDraftArguments(raw: unknown): string {
  if (!hasDraftArguments(raw)) return "";
  const json = JSON.stringify(boundedDraftValue(raw, 0), null, 2) ?? "";
  return truncateWithMarker(redactDraftText(json), DRAFT_STEP_CHARS);
}

const DRAFT_NAME_MAX = 40;

/**
 * A name derived from the workflow's goal (#218). `workflow-mx7e9e95-80ed547a` is unreadable, so the
 * slug comes from the request and the capture id stays metadata. Truncation happens on a word
 * boundary, because half a word (`…-advisory-and-prove`) is not more readable than a shorter slug.
 */
export function deriveDraftName(goal: string): string {
  const words = goal
    .toLowerCase()
    .normalize("NFKD")
    .replaceAll(/[^a-z0-9]+/g, "-")
    .split("-")
    .filter((word) => word !== "");
  const slug: string[] = [];
  let length = 0;
  for (const word of words) {
    const extra = slug.length === 0 ? word.length : word.length + 1;
    if (length + extra > DRAFT_NAME_MAX && slug.length > 0) break;
    slug.push(word);
    length += extra;
  }
  const joined = slug.join("-").slice(0, DRAFT_NAME_MAX).replaceAll(/-+$/g, "");
  if (joined === "" || !SKILL_NAME_PATTERN.test(joined)) return "captured-workflow";
  return joined;
}

/** Sentences of the final answer that claim the work was verified. */
export function verificationSentences(answer: string): string[] {
  const sentences = answer
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== "" && VERIFICATION_PATTERN.test(sentence));
  const bounded: string[] = [];
  let budget = DRAFT_VERIFICATION_CHARS;
  for (const sentence of sentences) {
    if (budget <= 0) break;
    const text = truncateWithMarker(redactDraftText(sentence), budget);
    bounded.push(text);
    budget -= text.length;
  }
  return bounded;
}

/**
 * Title and description of a `SKILL.md`, preferring YAML frontmatter.
 */
export function parseMarkdownSkill(
  content: string,
  fallbackName: string,
): {
  title: string;
  description: string;
} {
  const title = content.match(/^#\s+(.+)$/m)?.[1]?.trim() || fallbackName;
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const fromFrontmatter = frontmatter?.[1]
    ?.match(/^description:\s*(.+)$/m)?.[1]
    ?.trim()
    .replaceAll(/^["']|["']$/g, "");
  if (fromFrontmatter) return { title, description: fromFrontmatter };

  const lines = content.split(/\r?\n/);
  const description =
    lines.find(
      (line) =>
        line.trim() !== "" &&
        !line.startsWith("#") &&
        line.trim() !== "---" &&
        !line.includes(": ") &&
        !line.startsWith("```"),
    ) ?? "Reusable agent workflow.";
  return { title, description: description.trim() };
}

export function formatInvocationResult(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2) ?? "undefined";
}

export function parseParameters(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined || raw.trim() === "") return {};
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Skill parameters must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}
