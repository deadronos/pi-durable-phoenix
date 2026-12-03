import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, Harness } from "@earendil-works/pi-durable";

import { fileModuleRevision } from "./extension-loader.ts";
import { SkillDraftManager } from "./skills/drafts.ts";
import { SkillsDoc } from "./skills/state.ts";
import {
  DEFAULT_MINIMUM_DISTINCT_TOOLS,
  ENTRYPOINT_NAMES,
  formatInvocationResult,
  parseMarkdownSkill,
  SKILL_NAME_PATTERN,
  validateSkillName,
} from "./skills/parsing.ts";
import type {
  SkillManagerOptions,
  SkillSummary,
  SkillDetails,
  SkillInvocation,
  SkillEntrypoint,
} from "./skills/types.ts";
export { SkillsDoc } from "./skills/state.ts";
export type {
  SkillDraftRecord,
  SkillDraftSummary,
  SkillDetails,
  SkillEntrypoint,
  SkillInvocation,
  SkillManagerOptions,
  SkillSummary,
  SkillUsageRecord,
} from "./skills/types.ts";

export class SkillManager {
  private readonly draftManager: SkillDraftManager;
  readonly skillsDir: string;
  private readonly harness: Harness;
  private readonly now: () => number;
  private readonly readSkillFile: (path: string) => string;

  constructor(options: SkillManagerOptions) {
    this.skillsDir = resolve(options.skillsDir);
    this.harness = options.harness;
    this.now = options.now ?? Date.now;
    this.readSkillFile = options.readSkillFile ?? ((path: string) => readFileSync(path, "utf8"));
    this.draftManager = new SkillDraftManager({
      harness: this.harness,
      skillsDir: this.skillsDir,
      minimumDistinctTools: options.minimumDistinctTools ?? DEFAULT_MINIMUM_DISTINCT_TOOLS,
      now: this.now,
      showSkill: (name, context) => this.show(name, context),
    });
    mkdirSync(this.skillsDir, { recursive: true });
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
      // unload; `mtimeNs:size` gives a new URL exactly when the file changed.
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

  finishCapture(
    conversationId: ConversationId,
    firstEntry: EntryId,
    lastEntry: EntryId,
    answer: string,
    context: Context,
  ) {
    return this.draftManager.finishCapture(conversationId, firstEntry, lastEntry, answer, context);
  }

  listDrafts(context: Context) {
    return this.draftManager.listDrafts(context);
  }

  showDraft(id: string) {
    return this.draftManager.showDraft(id);
  }

  approveDraft(id: string, approvedName: string | undefined, context: Context) {
    return this.draftManager.approveDraft(id, approvedName, context);
  }

  rejectDraft(id: string, context: Context) {
    return this.draftManager.rejectDraft(id, context);
  }
}

export { createSkillsExtension } from "./skills/extension.ts";
