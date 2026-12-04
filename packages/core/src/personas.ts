import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineDoc } from "@earendil-works/pi-durable";

export const PERSONA_FILES = ["AGENTS.md", "SOUL.md", "USER.md", "MEMORY.md"] as const;
export type PersonaFileName = (typeof PERSONA_FILES)[number];
export const HEARTBEAT_FILE = "HEARTBEAT.md";

export const ConversationPersonaDoc = defineDoc<{ name: string }>({
  kind: "phoenix.persona",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ name: "main" }),
  checkpointWhen: () => false,
});

const DEFAULT_PERSONA_TEMPLATES: Record<PersonaFileName, string> = {
  "AGENTS.md": [
    "# AGENTS.md — Operational Guidelines",
    "",
    "- Prefer verifying code changes with `tsc --noEmit`, `oxlint`, `oxfmt --check`, and tests before requesting a swap.",
    "- Keep persistent state in `~/workspace` or `/app/runtime/data`; never mutate the live slot directly.",
    "- Be concise, accurate, and explicit about what you verified.",
  ].join("\n"),
  "SOUL.md": [
    "# SOUL.md — Persona & Tone",
    "",
    "- Name: Phoenix (`main`)",
    "- Tone: pragmatic, helpful, direct, and technically sharp.",
    "- Proactively flag risks or edge cases, but keep replies readable in Telegram.",
  ].join("\n"),
  "USER.md": [
    "# USER.md — User Context",
    "",
    "- Add your preferences, timezone, projects, and working style here so Phoenix keeps them in mind.",
  ].join("\n"),
  "MEMORY.md": [
    "# MEMORY.md — Long-Term Notes",
    "",
    "- Store durable facts, recurring decisions, and environment notes here.",
  ].join("\n"),
};

const DEFAULT_HEARTBEAT_TEMPLATE = [
  "# HEARTBEAT.md — Proactive Check Checklist",
  "",
  "# Add bullet items here for periodic background checks when heartbeat is enabled.",
  "# If nothing needs attention, reply with HEARTBEAT_OK.",
].join("\n");
interface CachedFile {
  mtimeMs: number;
  size: number;
  content: string;
}

const MAX_SECTION_CHARS = 12_000;

export function sanitizePersonaName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]/g, "");
  return cleaned || "main";
}

export class PersonaManager {
  private readonly cache = new Map<string, CachedFile>();
  private personasDir: string;

  constructor(personasDir: string) {
    this.personasDir = personasDir;
    this.ensurePersonaSeeded("main");
  }

  setPersonasDir(dir: string): void {
    if (this.personasDir !== dir) {
      this.personasDir = dir;
      this.ensurePersonaSeeded("main");
    }
  }

  getPersonasDir(): string {
    return this.personasDir;
  }

  ensurePersonaSeeded(name: string, seedMissingFiles = true): string {
    const safeName = sanitizePersonaName(name);
    const dir = join(this.personasDir, safeName);
    mkdirSync(dir, { recursive: true });
    if (seedMissingFiles) {
      for (const file of PERSONA_FILES) {
        const filePath = join(dir, file);
        if (!existsSync(filePath)) {
          writeFileSync(filePath, `${DEFAULT_PERSONA_TEMPLATES[file]}\n`, "utf8");
        }
      }
      const hbPath = join(dir, HEARTBEAT_FILE);
      if (!existsSync(hbPath)) {
        writeFileSync(hbPath, `${DEFAULT_HEARTBEAT_TEMPLATE}\n`, "utf8");
      }
    }
    return dir;
  }

  listPersonas(): string[] {
    this.ensurePersonaSeeded("main");
    try {
      return readdirSync(this.personasDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name)
        .toSorted();
    } catch {
      return ["main"];
    }
  }

  personaExists(name: string): boolean {
    const safeName = sanitizePersonaName(name);
    return existsSync(join(this.personasDir, safeName));
  }

  /**
   * Read a persona Markdown file with mtime- and size-based caching so unchanged content
   * produces byte-identical prompt sections and preserves provider prompt caches.
   */
  readPersonaFile(
    personaName: string,
    fileName: PersonaFileName | typeof HEARTBEAT_FILE,
  ): string | undefined {
    const safeName = sanitizePersonaName(personaName);
    const filePath = join(this.personasDir, safeName, fileName);
    if (!existsSync(filePath)) {
      return undefined;
    }

    try {
      const stat = statSync(filePath);
      const cached = this.cache.get(filePath);
      if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.content || undefined;
      }

      const raw = readFileSync(filePath, "utf8").trim();
      const content =
        raw.length > MAX_SECTION_CHARS
          ? `${raw.slice(0, MAX_SECTION_CHARS)}\n\n...(truncated ${raw.length - MAX_SECTION_CHARS} chars)`
          : raw;

      this.cache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, content });
      return content || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Returns HEARTBEAT.md content only if it contains actionable non-comment/non-heading lines.
   */
  readActionableHeartbeat(personaName: string): string | undefined {
    const content = this.readPersonaFile(personaName, HEARTBEAT_FILE);
    if (!content) return undefined;
    const hasActionable = content.split(/\r?\n/).some((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      if (trimmed.startsWith("#")) return false;
      return true;
    });
    return hasActionable ? content : undefined;
  }
}
