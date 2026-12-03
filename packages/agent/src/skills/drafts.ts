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
import { stripOriginMarker, textOf, writeFileAtomic } from "@pi-phoenix/core";
import { SkillsDoc } from "./state.ts";
import type { SkillDraftRecord, SkillDetails, SkillDraftSummary, SkillSummary } from "./types.ts";
import {
  DRAFT_ERROR_CHARS,
  DRAFT_GOAL_CHARS,
  deriveDraftName,
  hasDraftArguments,
  redactDraftText,
  renderDraftArguments,
  SKILL_NAME_PATTERN,
  truncateWithMarker,
  validateDraftId,
  validateSkillName,
  VERIFICATION_COMMAND_PATTERN,
  VERIFICATION_PATTERN,
  verificationSentences,
} from "./parsing.ts";

interface CapturedToolCall {
  id: string;
  name: string;
  /** Raw arguments, kept in memory only; `argumentsText` is what reaches the skill file. */
  raw: unknown;
  /** Redacted, bounded, concrete arguments; "" when the call carried none. */
  argumentsText: string;
  failed: boolean;
  /** Redacted error excerpt, or null when the failure left no usable text. */
  failure: string | null;
}

/** Text of a transcript message whose content may be a bare string or a block list. */
function messageText(message: { content?: unknown }): string {
  const content = message.content;
  if (typeof content === "string") return content.trim();
  return textOf({ content: Array.isArray(content) ? content : undefined });
}

/** First line of a goal, bounded — the readable form of "what was asked". */
function goalLine(goal: string): string {
  const firstLine = goal.split(/\r?\n/).find((line) => line.trim() !== "") ?? "";
  return truncateWithMarker(firstLine.trim(), DRAFT_GOAL_CHARS);
}

/** The `command` an exec-style tool call ran, if it has one. */
function commandOf(raw: unknown): string | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const command = (raw as Record<string, unknown>).command;
  return typeof command === "string" ? command : undefined;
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
    let goal = "";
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
          // The human request that started the workflow is the draft's trigger and its name (#218).
          if (message.role === "user" && goal === "") {
            goal = stripOriginMarker(messageText(message));
          }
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
                raw: block.arguments,
                argumentsText: renderDraftArguments(block.arguments),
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
              // Record *why* it failed: the error text is the most valuable part of a recovery (#218).
              const error = redactDraftText(messageText(message))
                .replaceAll(/<\/?harness>/g, " ")
                .replaceAll(/\s+/g, " ")
                .trim();
              call.failure =
                error === ""
                  ? null
                  : truncateWithMarker(
                      error
                        .split(/\r?\n/)
                        .filter((l) => l.trim() !== "")
                        .slice(0, 3)
                        .join(" "),
                      DRAFT_ERROR_CHARS,
                    );
            }
          }
        }
      }
      cursor = page.next;
    } while (cursor !== undefined);

    // #218: drop failed steps that left no reason. A `(failed)` with no error is a shrug.
    const steps = calls.filter((call) => !call.failed || call.failure !== null);
    const distinctTools = new Set(steps.map((call) => call.name));
    const firstFailure = steps.findIndex((call) => call.failed);
    const recovered =
      firstFailure >= 0 && steps.slice(firstFailure + 1).some((call) => !call.failed);
    if (distinctTools.size < this.minimumDistinctTools || !recovered) return undefined;
    // #218: silence beats noise. Schema-only steps are exactly the draft that sat unread for a day.
    if (!steps.some((call) => hasDraftArguments(call.raw))) return undefined;

    const now = this.now();
    const id = validateDraftId(`workflow-${now.toString(36)}-${randomBytes(4).toString("hex")}`);
    const draftDir = join(this.draftsDir, id);
    const goalText = goalLine(goal);
    const name = deriveDraftName(goal === "" ? `captured ${[...distinctTools].join(" ")}` : goal);
    const record: SkillDraftRecord = {
      id,
      name,
      createdAt: now,
      conversationId,
      toolCount: distinctTools.size,
      ...(goalText === "" ? {} : { goal: goalText }),
    };
    mkdirSync(draftDir, { recursive: true });

    const renderedSteps = steps
      .map((call, index) => {
        const label = `${String(index + 1)}. Call \`${call.name}\`${call.failed ? " (failed)" : ""}`;
        return call.argumentsText === ""
          ? `${label} with no arguments.`
          : `${label} with:\n\n\`\`\`json\n${call.argumentsText}\n\`\`\``;
      })
      .join("\n\n");
    const failures = steps
      .flatMap((call, index) => {
        if (!call.failed || call.failure === null) return [];
        const recoveredBy = steps.slice(index + 1).findIndex((next) => !next.failed);
        const recovery =
          recoveredBy === -1
            ? ""
            : ` Recovered by step ${String(index + recoveredBy + 2)} (\`${steps[index + recoveredBy + 1]!.name}\`).`;
        return [
          `- Step ${String(index + 1)} (\`${call.name}\`) failed: ${call.failure}${recovery}`,
        ];
      })
      .join("\n");
    // #218: the command that proved the result, not "the turn said it worked".
    const proved = [
      ...verificationSentences(answer).map((sentence) => `- The turn reported: ${sentence}`),
      ...steps.flatMap((call, index) => {
        const command = commandOf(call.raw);
        return command !== undefined && VERIFICATION_COMMAND_PATTERN.test(command)
          ? [
              `- Step ${String(index + 1)} ran \`${truncateWithMarker(redactDraftText(command), 200)}\`${call.failed ? " (failed)" : ""}.`,
            ]
          : [];
      }),
    ].join("\n");
    const trigger =
      goalText === ""
        ? `Use when a task needs this verified sequence of tools: ${[...distinctTools].join(", ")}.`
        : `Use when a request resembles "${goalText}" and needs: ${[...distinctTools].join(", ")}.`;
    const description = truncateWithMarker(
      goalText === ""
        ? `Captured ${String(distinctTools.size)}-tool workflow awaiting owner review`
        : `Captured workflow for: ${goalText}`,
      200,
    ).replaceAll(/\r?\n/g, " ");
    const content = redactDraftText(
      [
        "---",
        `name: ${name}`,
        `description: "${description.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
        `draft: ${id}`,
        "---",
        "",
        `# ${name}`,
        "",
        "## Goal",
        "",
        goalText === "" ? "_(the request that started this workflow was not captured)_" : goalText,
        "",
        "## Trigger",
        "",
        trigger,
        "",
        "## Prerequisites",
        "",
        "- Confirm the required services and inputs are available.",
        "- Review every staged command before approval.",
        "",
        "## Steps",
        "",
        renderedSteps,
        "",
        "## Verification",
        "",
        proved === ""
          ? "The original turn reported successful verification but no command was captured. Re-run the final checks before reusing these steps."
          : proved,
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
      goal: record.goal ?? null,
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
        // Drafts staged before #218 have no recorded goal; they still list.
        goal: metadata?.goal ?? null,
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
    // #218: propose the name derived from the goal, not the opaque capture id.
    const staged =
      approvedName === undefined ? await this.harness.snapshot(SkillsDoc, context) : undefined;
    const targetName = validateSkillName(
      approvedName?.trim() || staged?.drafts[safeId]?.name || safeId,
    );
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
