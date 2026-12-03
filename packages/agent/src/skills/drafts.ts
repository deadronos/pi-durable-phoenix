import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
  type Cursor,
  type ConversationId,
  type EntryId,
  type Harness,
} from "@earendil-works/pi-durable";
import { writeFileAtomic } from "@pi-phoenix/core";
import { SkillsDoc } from "./state.ts";
import type { SkillDraftRecord, SkillDetails, SkillDraftSummary, SkillSummary } from "./types.ts";
import {
  redactDraftText,
  SKILL_NAME_PATTERN,
  summarizeDraftValue,
  validateDraftId,
  validateSkillName,
  VERIFICATION_PATTERN,
} from "./parsing.ts";

interface CapturedToolCall {
  name: string;
  arguments: string;
  failed: boolean;
  failure: string | null;
}

export class SkillDraftManager {
  private readonly skillsDir: string;
  private readonly draftsDir: string;
  private readonly harness: Harness;
  private readonly minimumDistinctTools: number;
  private readonly now: () => number;
  private readonly showSkill: (name: string, context: Context) => Promise<SkillDetails>;

  constructor(options: {
    harness: Harness;
    skillsDir: string;
    minimumDistinctTools: number;
    now: () => number;
    showSkill: (name: string, context: Context) => Promise<SkillDetails>;
  }) {
    this.harness = options.harness;
    this.skillsDir = options.skillsDir;
    this.draftsDir = join(this.skillsDir, ".drafts");
    this.minimumDistinctTools = options.minimumDistinctTools;
    this.now = options.now;
    this.showSkill = options.showSkill;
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
    const target = join(this.skillsDir, targetName);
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
    const approved = await this.showSkill(targetName, context);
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
