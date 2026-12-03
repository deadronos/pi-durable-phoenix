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
      /\b(cookie|set-cookie|sessionid|authorization)(\s*[:=]\s*)([^\s;,]+)/gi,
      "$1$2[redacted-header]",
    )
    .replaceAll(/(?:\/home\/|\/Users\/)[^\s"'`]+/g, "[redacted-path]");
}

export function summarizeDraftValue(value: unknown): unknown {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) return { type: "array", length: value.length };
  if (typeof value === "object") {
    return { type: "object", fieldCount: Object.keys(value).length };
  }
  return { type: typeof value };
}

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
