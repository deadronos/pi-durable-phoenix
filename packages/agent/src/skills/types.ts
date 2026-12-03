import type { ConversationId, Harness } from "@earendil-works/pi-durable";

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
  /** The request that started the workflow (#218). Absent on drafts captured before that fix. */
  goal?: string;
};

export type SkillsState = {
  usage: Record<string, SkillUsageRecord>;
  drafts: Record<string, SkillDraftRecord>;
};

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
  /** Null for drafts staged before #218, which recorded no goal. */
  goal: string | null;
}

export interface SkillEntrypoint {
  readonly parameters?: unknown;
  invoke(
    input: Readonly<Record<string, unknown>>,
    context: { readonly skillName: string; readonly skillDir: string },
  ): unknown | Promise<unknown>;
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
