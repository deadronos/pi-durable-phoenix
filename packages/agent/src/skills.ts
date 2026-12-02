import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import {
  type Cursor,
  type ConversationId,
  defineDoc,
  defineExtension,
  defineTool,
  type EntryId,
  type Harness,
} from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { redactText } from "@pi-phoenix/core";
import { fileModuleRevision } from "./extension-loader.ts";

export type SkillUsageRecord = {
  useCount: number;
  lastUsedAt: number;
};

export type SkillDraftRecord = {
  id: string;
  name: string;
  createdAt: number;
  conversationId: ConversationId;
  toolCount: number;
};

type SkillsState = {
  usage: Record<string, SkillUsageRecord>;
  drafts: Record<string, SkillDraftRecord>;
};

export const SkillsDoc = defineDoc<SkillsState>({
  kind: "phoenix.skills",
  version: 1,
  scope: "session",
  initial: () => ({ usage: {}, drafts: {} }),
  checkpointWhen: () => false,
});

export interface SkillSummary {
  name: string;
  title: string;
  description: string;
  executable: boolean;
  useCount: number;
  lastUsedAt: number | null;
  path: string;
}

export interface SkillDetails extends SkillSummary {
  content: string;
}

export interface SkillInvocation {
  mode: "prose" | "executable";
  text: string;
}

export interface SkillDraftSummary {
  id: string;
  name: string;
  path: string;
  createdAt: number;
  conversationId: ConversationId | null;
  toolCount: number;
}

export interface SkillEntrypoint {
  readonly parameters?: unknown;
  invoke(
    input: Readonly<Record<string, unknown>>,
    context: { readonly skillName: string; readonly skillDir: string },
  ): unknown | Promise<unknown>;
}

interface CapturedToolCall {
  name: string;
  arguments: string;
  failed: boolean;
  failure: string | null;
}

export interface SkillManagerOptions {
  harness: Harness;
  skillsDir: string;
  minimumDistinctTools?: number;
  now?: () => number;
  /**
   * Test seam (#117): every `SKILL.md` read goes through this, so a test can prove `search()` and
   * `show()` read each file once instead of twice.
   */
  readSkillFile?: (path: string) => string;
}

const ENTRYPOINT_NAMES = ["skill.ts", "skill.mts", "skill.mjs", "skill.js"] as const;
const DEFAULT_MINIMUM_DISTINCT_TOOLS = 3;
const SKILL_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const VERIFICATION_PATTERN =
  /\b(?:verified|verification complete|checks?\s+(?:pass|passed)|tests?\s+(?:pass|passed)|successfully\s+verified)\b/i;

function validateSkillName(name: string): string {
  const normalized = name.trim();
  if (!SKILL_NAME_PATTERN.test(normalized)) {
    throw new Error(
      `Invalid skill name "${name}". Use 1-64 lowercase letters, digits, and single hyphens.`,
    );
  }
  return normalized;
}

function validateDraftId(id: string): string {
  const normalized = id.trim();
  if (!SKILL_NAME_PATTERN.test(normalized)) {
    throw new Error("Invalid skill draft id.");
  }
  return normalized;
}

function redactDraftText(input: string): string {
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

function summarizeDraftValue(value: unknown): unknown {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) return { type: "array", length: value.length };
  if (typeof value === "object") {
    return { type: "object", fieldCount: Object.keys(value).length };
  }
  return { type: typeof value };
}

function parseMarkdownSkill(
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

function formatInvocationResult(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2) ?? "undefined";
}

function writeFileAtomic(path: string, content: string): void {
  const tempPath = `${path}.tmp-${process.pid}-${Date.now().toString(36)}`;
  writeFileSync(tempPath, content, "utf8");
  renameSync(tempPath, path);
}

function parseParameters(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined || raw.trim() === "") return {};
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Skill parameters must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

export class SkillManager {
  readonly skillsDir: string;
  private readonly draftsDir: string;
  private readonly harness: Harness;
  private readonly minimumDistinctTools: number;
  private readonly now: () => number;
  private readonly readSkillFile: (path: string) => string;

  constructor(options: SkillManagerOptions) {
    this.skillsDir = resolve(options.skillsDir);
    this.draftsDir = join(this.skillsDir, ".drafts");
    this.harness = options.harness;
    this.minimumDistinctTools = options.minimumDistinctTools ?? DEFAULT_MINIMUM_DISTINCT_TOOLS;
    this.now = options.now ?? Date.now;
    this.readSkillFile = options.readSkillFile ?? ((path: string) => readFileSync(path, "utf8"));
    mkdirSync(this.skillsDir, { recursive: true });
    mkdirSync(this.draftsDir, { recursive: true });
  }

  private skillPath(name: string): string {
    return join(this.skillsDir, validateSkillName(name));
  }

  private entrypointPath(skillDir: string): string | undefined {
    for (const name of ENTRYPOINT_NAMES) {
      const path = join(skillDir, name);
      if (existsSync(path)) return path;
    }
    return undefined;
  }

  private discoverNames(): string[] {
    if (!existsSync(this.skillsDir)) return [];
    return readdirSync(this.skillsDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.name.startsWith(".") &&
          SKILL_NAME_PATTERN.test(entry.name) &&
          existsSync(join(this.skillsDir, entry.name, "SKILL.md")),
      )
      .map((entry) => entry.name)
      .toSorted();
  }

  /**
   * One pass over the skill directory, reading each `SKILL.md` exactly once (#117).
   *
   * `search()` and `show()` used to call `list()` (which read every SKILL.md) and then read the
   * same files again — one extra sync read of every skill body per search, on a hot tool path.
   */
  private async scan(context: Context): Promise<{ summary: SkillSummary; content: string }[]> {
    const state = await this.harness.snapshot(SkillsDoc, context);
    return this.discoverNames().map((name) => {
      const skillDir = this.skillPath(name);
      const content = this.readSkillFile(join(skillDir, "SKILL.md"));
      const parsed = parseMarkdownSkill(content, name);
      const usage = state?.usage[name];
      return {
        content,
        summary: {
          name,
          title: parsed.title,
          description: parsed.description,
          executable: this.entrypointPath(skillDir) !== undefined,
          useCount: usage?.useCount ?? 0,
          lastUsedAt: usage?.lastUsedAt ?? null,
          path: `skills/${name}/SKILL.md`,
        },
      };
    });
  }

  async list(context: Context): Promise<SkillSummary[]> {
    return (await this.scan(context)).map((entry) => entry.summary);
  }

  async search(query: string, limit: number, context: Context): Promise<SkillSummary[]> {
    const needle = query.trim().toLocaleLowerCase();
    if (needle === "") return [];
    const matches: SkillSummary[] = [];
    for (const { summary, content } of await this.scan(context)) {
      if (
        summary.name.includes(needle) ||
        summary.title.toLocaleLowerCase().includes(needle) ||
        summary.description.toLocaleLowerCase().includes(needle) ||
        content.toLocaleLowerCase().includes(needle)
      ) {
        matches.push(summary);
      }
      if (matches.length >= Math.max(1, Math.min(25, limit))) break;
    }
    return matches;
  }

  async show(name: string, context: Context): Promise<SkillDetails> {
    const safeName = validateSkillName(name);
    const skillPath = join(this.skillPath(safeName), "SKILL.md");
    if (!existsSync(skillPath)) throw new Error(`Skill "${safeName}" not found.`);
    const found = (await this.scan(context)).find((entry) => entry.summary.name === safeName);
    if (found === undefined) throw new Error(`Skill "${safeName}" not found.`);
    return { ...found.summary, content: found.content };
  }

  private async recordUse(name: string, context: Context): Promise<void> {
    const now = this.now();
    await this.harness.commit(async (tx) => {
      const state = await tx.doc(SkillsDoc);
      const previous = state.usage[name];
      state.usage[name] = {
        useCount: (previous?.useCount ?? 0) + 1,
        lastUsedAt: now,
      };
    }, context);
  }

  async invoke(
    name: string,
    parameters: Record<string, unknown>,
    context: Context,
  ): Promise<SkillInvocation> {
    const safeName = validateSkillName(name);
    const skill = await this.show(safeName, context);
    const skillDir = this.skillPath(safeName);
    const entrypointPath = this.entrypointPath(skillDir);

    let invocation: SkillInvocation;
    if (entrypointPath === undefined) {
      const rendered = skill.content.replaceAll(
        /\{\{\s*([a-zA-Z_][\w-]*)\s*\}\}/g,
        (placeholder, key: string) =>
          Object.hasOwn(parameters, key) ? String(parameters[key]) : placeholder,
      );
      invocation = { mode: "prose", text: rendered };
    } else {
      // #117: keyed by the module's own revision instead of `Date.now()`. A fresh URL per call meant
      // every invocation of an unchanged skill allocated another module graph that ESM can never
      // unload; `mtimeMs:size` gives a new URL exactly when the file changed.
      const moduleUrl = pathToFileURL(entrypointPath);
      moduleUrl.searchParams.set("v", fileModuleRevision(entrypointPath) ?? String(Date.now()));
      const loaded = (await import(moduleUrl.href)) as {
        default?: unknown;
        skill?: unknown;
      };
      const candidate = loaded.skill ?? loaded.default;
      const entrypoint =
        typeof candidate === "function"
          ? { invoke: candidate as SkillEntrypoint["invoke"] }
          : (candidate as Partial<SkillEntrypoint>);
      if (entrypoint === null || typeof entrypoint.invoke !== "function") {
        throw new Error(
          `Skill "${safeName}" entrypoint must export a function or an object with invoke().`,
        );
      }
      const result = await entrypoint.invoke(parameters, { skillName: safeName, skillDir });
      invocation = { mode: "executable", text: formatInvocationResult(result) };
    }

    await this.recordUse(safeName, context);
    return invocation;
  }

  async finishCapture(
    conversationId: ConversationId,
    firstEntry: EntryId,
    lastEntry: EntryId,
    answer: string,
    context: Context,
  ): Promise<SkillDraftSummary | undefined> {
    if (!VERIFICATION_PATTERN.test(answer)) return undefined;
    const conversation = await this.harness.conversation(conversationId, context);
    if (conversation === undefined) return undefined;
    const calls: (CapturedToolCall & { id: string })[] = [];
    const byId = new Map<string, CapturedToolCall & { id: string }>();
    let cursor: Cursor | undefined;
    do {
      const page = await conversation.entries(
        { minEntryId: firstEntry, maxEntryId: lastEntry, order: "ascending" },
        100,
        cursor,
        context,
      );
      for (const entry of page.items) {
        for (const rawMessage of entry.model ?? []) {
          const message = rawMessage as {
            role?: unknown;
            content?: unknown;
            toolCallId?: unknown;
            isError?: unknown;
          };
          if (message.role === "assistant" && Array.isArray(message.content)) {
            for (const rawBlock of message.content) {
              const block = rawBlock as {
                type?: unknown;
                id?: unknown;
                name?: unknown;
                arguments?: unknown;
              };
              if (
                block.type !== "toolCall" ||
                typeof block.id !== "string" ||
                typeof block.name !== "string" ||
                block.name.startsWith("skill_")
              ) {
                continue;
              }
              const call = {
                id: block.id,
                name: block.name,
                arguments: JSON.stringify(summarizeDraftValue(block.arguments), null, 2),
                failed: false,
                failure: null,
              } satisfies CapturedToolCall & { id: string };
              calls.push(call);
              byId.set(call.id, call);
            }
          }
          if (
            message.role === "toolResult" &&
            typeof message.toolCallId === "string" &&
            message.isError === true
          ) {
            const call = byId.get(message.toolCallId);
            if (call !== undefined) {
              call.failed = true;
              call.failure = "Raw tool output omitted before draft persistence.";
            }
          }
        }
      }
      cursor = page.next;
    } while (cursor !== undefined);

    const distinctTools = new Set(calls.map((call) => call.name));
    const firstFailure = calls.findIndex((call) => call.failed);
    const recovered =
      firstFailure >= 0 && calls.slice(firstFailure + 1).some((call) => !call.failed);
    if (distinctTools.size < this.minimumDistinctTools || !recovered) {
      return undefined;
    }

    const now = this.now();
    const id = validateDraftId(`workflow-${now.toString(36)}-${randomBytes(4).toString("hex")}`);
    const draftDir = join(this.draftsDir, id);
    const record: SkillDraftRecord = {
      id,
      name: id,
      createdAt: now,
      conversationId,
      toolCount: distinctTools.size,
    };
    mkdirSync(draftDir, { recursive: true });

    const steps = calls
      .map(
        (call, index) =>
          `${String(index + 1)}. Call \`${call.name}\`${call.failed ? " (failed)" : ""} with:\n\n\`\`\`json\n${call.arguments}\n\`\`\``,
      )
      .join("\n\n");
    const failures = calls
      .filter((call) => call.failure !== null)
      .map((call) => `- \`${call.name}\`: ${call.failure}`)
      .join("\n");
    const content = redactDraftText(
      [
        "---",
        `name: ${id}`,
        `description: Captured ${String(distinctTools.size)}-tool workflow awaiting owner review`,
        "---",
        "",
        `# ${id}`,
        "",
        "## Trigger",
        "",
        `Use when a task requires this verified sequence of tools: ${[...distinctTools].join(", ")}.`,
        "",
        "## Prerequisites",
        "",
        "- Confirm the required services and inputs are available.",
        "- Review every staged command before approval.",
        "",
        "## Steps",
        "",
        steps,
        "",
        "## Verification",
        "",
        "The original turn explicitly reported successful verification. Re-run the final checks after reproducing these steps.",
        "",
        "## Known failure modes",
        "",
        failures || "- No tool failures were observed.",
        "",
      ].join("\n"),
    );
    writeFileAtomic(join(draftDir, "SKILL.md"), content);

    await this.harness.commit(async (tx) => {
      const state = await tx.doc(SkillsDoc);
      state.drafts[id] = record;
    }, context);

    return {
      ...record,
      path: `skills/.drafts/${id}/SKILL.md`,
    };
  }

  async listDrafts(context: Context): Promise<SkillDraftSummary[]> {
    const state = await this.harness.snapshot(SkillsDoc, context);
    if (!existsSync(this.draftsDir)) return [];
    const drafts: SkillDraftSummary[] = [];
    for (const entry of readdirSync(this.draftsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SKILL_NAME_PATTERN.test(entry.name)) continue;
      const skillPath = join(this.draftsDir, entry.name, "SKILL.md");
      if (!existsSync(skillPath)) continue;
      const metadata = state?.drafts[entry.name];
      drafts.push({
        id: entry.name,
        name: metadata?.name ?? entry.name,
        path: `skills/.drafts/${entry.name}/SKILL.md`,
        createdAt: metadata?.createdAt ?? 0,
        conversationId: metadata?.conversationId ?? null,
        toolCount: metadata?.toolCount ?? 0,
      });
    }
    return drafts.toSorted((a, b) => b.createdAt - a.createdAt);
  }

  showDraft(id: string): string {
    const safeId = validateDraftId(id);
    const path = join(this.draftsDir, safeId, "SKILL.md");
    if (!existsSync(path)) throw new Error(`Skill draft "${safeId}" not found.`);
    return readFileSync(path, "utf8");
  }

  async approveDraft(
    id: string,
    approvedName: string | undefined,
    context: Context,
  ): Promise<SkillSummary> {
    const safeId = validateDraftId(id);
    const targetName = validateSkillName(approvedName?.trim() || safeId);
    const source = join(this.draftsDir, safeId);
    const target = this.skillPath(targetName);
    if (!existsSync(join(source, "SKILL.md")))
      throw new Error(`Skill draft "${safeId}" not found.`);
    if (existsSync(target)) throw new Error(`Skill "${targetName}" already exists.`);
    renameSync(source, target);
    if (targetName !== safeId) {
      const skillPath = join(target, "SKILL.md");
      const renamed = readFileSync(skillPath, "utf8")
        .replace(/^name:.*$/m, `name: ${targetName}`)
        .replace(/^# .*$/m, `# ${targetName}`);
      writeFileAtomic(skillPath, renamed);
    }

    await this.harness.commit(async (tx) => {
      const state = await tx.doc(SkillsDoc);
      delete state.drafts[safeId];
    }, context);
    const approved = await this.show(targetName, context);
    return approved;
  }

  async rejectDraft(id: string, context: Context): Promise<boolean> {
    const safeId = validateDraftId(id);
    const draftDir = join(this.draftsDir, safeId);
    const existed = existsSync(draftDir);
    if (existed) rmSync(draftDir, { recursive: true, force: true });
    await this.harness.commit(async (tx) => {
      const state = await tx.doc(SkillsDoc);
      delete state.drafts[safeId];
    }, context);
    return existed;
  }
}

export function createSkillsExtension(getManager: () => SkillManager) {
  const skillList = defineTool({
    name: "skill_list",
    description:
      "List reusable workflow skills and their use count, last use, and executable/prose mode.",
    parameters: obj({}),
    replay: "safe",
    execute: async (_args, _api, context) => ({
      output: [{ type: "text", text: JSON.stringify(await getManager().list(context), null, 2) }],
    }),
  });
  const skillSearch = defineTool({
    name: "skill_search",
    description:
      'Search reusable workflow skills before improvising a recurring workflow (for example, "deploy" or "release").',
    parameters: obj({
      query: str({ description: "Keywords to find in skill names and instructions." }),
      limit: opt(int({ minimum: 1, maximum: 25 })),
    }),
    replay: "safe",
    execute: async (args, _api, context) => ({
      output: [
        {
          type: "text",
          text: JSON.stringify(
            await getManager().search(args.query, args.limit ?? 8, context),
            null,
            2,
          ),
        },
      ],
    }),
  });
  const skillShow = defineTool({
    name: "skill_show",
    description: "Read a skill's SKILL.md instructions without executing its optional entrypoint.",
    parameters: obj({ name: str({ description: "Skill name." }) }),
    replay: "safe",
    execute: async (args, _api, context) => {
      const skill = await getManager().show(args.name, context);
      return { output: [{ type: "text", text: skill.content }] };
    },
  });
  const skillInvoke = defineTool({
    name: "skill_invoke",
    description:
      "Invoke a published skill. Prose skills return their parameterized steps; typed skill.ts entrypoints execute with a JSON object.",
    parameters: obj({
      name: str({ description: "Published skill name." }),
      parameters: opt(str({ description: "JSON object with skill parameters." })),
    }),
    execute: async (args, _api, context) => {
      const result = await getManager().invoke(
        args.name,
        parseParameters(args.parameters),
        context,
      );
      return { output: [{ type: "text", text: result.text }] };
    },
  });
  const skillDrafts = defineTool({
    name: "skill_drafts",
    description: "List staged skill drafts captured from verified, failure-recovering workflows.",
    parameters: obj({}),
    replay: "safe",
    execute: async (_args, _api, context) => ({
      output: [
        { type: "text", text: JSON.stringify(await getManager().listDrafts(context), null, 2) },
      ],
    }),
  });

  return defineExtension({
    name: "phoenix-skills",
    tools: [skillList, skillSearch, skillShow, skillInvoke, skillDrafts],
  });
}
