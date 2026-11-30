import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  Conversation,
  ConversationId,
  Harness,
  Registry,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  ConversationPersonaDoc,
  ConversationRoleDoc,
  MAIN_SESSION_KEY,
  nextSessionKey,
  parseSessionKey,
  SESSION_AGENT,
  type SessionModelRef,
  type SessionRecord,
  SessionsDoc,
  slugifySessionName,
} from "@pi-phoenix/core";

/** Tools a subagent must never hold: only `main` may deploy or restart the container. */
export const SUBAGENT_FORBIDDEN_TOOLS = [
  "phoenix_request_swap",
  "phoenix_request_rebuild",
] as const;

export interface SessionManagerOptions {
  harness: Harness;
  registry: Registry;
  defaultPersona: string;
  ownerUserId: number;
  defaultModel: SessionModelRef | null;
  /** cwd handed to subagent conversations (normally the staging slot). */
  stagingDir: string;
}

export interface SpawnSessionInput {
  task: string;
  title?: string;
  slug?: string;
  persona?: string;
  model?: SessionModelRef | null;
}

export interface SessionActionResult {
  ok: boolean;
  error?: string;
}

function forbiddenToolRegistrations(registry: Registry): ToolRegistration[] {
  const forbidden = new Set<string>(SUBAGENT_FORBIDDEN_TOOLS);
  return registry
    .snapshot()
    .tools()
    .filter((entry) => forbidden.has(entry.tool.name))
    .map((entry) => entry.tool);
}

/**
 * Sessions are conversations plus a row in `SessionsDoc` — see `docs/agents/sessions.md`.
 * P1 keeps this minimal: create/list/steer/close. Budgets, durable task execution,
 * warm pool, write lease and retention are tracked in the milestone's later issues.
 */
export class SessionManager {
  private readonly harness: Harness;
  private readonly registry: Registry;
  private readonly defaultPersona: string;
  private readonly ownerUserId: number;
  private readonly defaultModel: SessionModelRef | null;
  private readonly stagingDir: string;

  constructor(options: SessionManagerOptions) {
    this.harness = options.harness;
    this.registry = options.registry;
    this.defaultPersona = options.defaultPersona;
    this.ownerUserId = options.ownerUserId;
    this.defaultModel = options.defaultModel;
    this.stagingDir = options.stagingDir;
  }

  private async readAll(): Promise<Record<string, SessionRecord>> {
    const doc = await this.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);
    return doc?.sessions ?? {};
  }

  async list(): Promise<SessionRecord[]> {
    const sessions = await this.readAll();
    return Object.values(sessions).toSorted((a, b) => b.updatedAt - a.updatedAt);
  }

  async get(key: string): Promise<SessionRecord | undefined> {
    const sessions = await this.readAll();
    return sessions[key];
  }

  /** Record the root conversation as `agent:main:main` if it is not in the store yet. */
  async ensureMain(conversationId: ConversationId): Promise<SessionRecord> {
    const existing = await this.get(MAIN_SESSION_KEY);
    if (existing !== undefined) return existing;
    const now = Date.now();
    const record: SessionRecord = {
      key: MAIN_SESSION_KEY,
      conversationId,
      parentKey: null,
      kind: "main",
      state: "idle",
      title: "main",
      persona: this.defaultPersona,
      model: this.defaultModel,
      createdAt: now,
      updatedAt: now,
      lastSummary: null,
      lastError: null,
    };
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      doc.sessions[MAIN_SESSION_KEY] = record;
    }, BACKGROUND_CONTEXT);
    return record;
  }

  async spawn(input: SpawnSessionInput): Promise<SessionRecord> {
    const task = input.task.trim();
    if (task === "") throw new Error("A subagent task description is required.");

    const sessions = await this.readAll();
    const slug = input.slug?.trim() || slugifySessionName(input.title ?? task);
    const key = nextSessionKey(sessions, SESSION_AGENT, slug);
    const persona = input.persona?.trim() || this.defaultPersona;
    const model = input.model === undefined ? this.defaultModel : input.model;
    const now = Date.now();

    const removedTools = forbiddenToolRegistrations(this.registry);
    const conversation = await this.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          cwd: this.stagingDir,
          ...(model === null ? {} : { model }),
          ...(removedTools.length === 0 ? {} : { tools: { remove: removedTools } }),
        },
        init: async (tx, conversationId) => {
          const roleDoc = await tx.doc(ConversationRoleDoc, conversationId);
          roleDoc.role = "owner";
          roleDoc.userId = this.ownerUserId;
          const personaDoc = await tx.doc(ConversationPersonaDoc, conversationId);
          personaDoc.name = persona;
        },
      },
      BACKGROUND_CONTEXT,
    );

    const record: SessionRecord = {
      key,
      conversationId: conversation.id,
      parentKey: MAIN_SESSION_KEY,
      kind: "task",
      state: "running",
      title: input.title?.trim() || task.slice(0, 80),
      persona,
      model,
      createdAt: now,
      updatedAt: now,
      lastSummary: null,
      lastError: null,
    };

    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      doc.sessions[key] = record;
    }, BACKGROUND_CONTEXT);

    await conversation.submit(
      { type: "input", content: task, requestId: `subagent:${key}:${String(now)}` },
      BACKGROUND_CONTEXT,
    );

    return record;
  }

  private async conversationFor(key: string): Promise<Conversation | undefined> {
    const record = await this.get(key);
    if (record === undefined) return undefined;
    return this.harness.conversation(record.conversationId, BACKGROUND_CONTEXT);
  }

  private async updateState(
    key: string,
    patch: Partial<Pick<SessionRecord, "state" | "lastSummary" | "lastError">>,
  ): Promise<void> {
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      const record = doc.sessions[key];
      if (record === undefined) return;
      Object.assign(record, patch, { updatedAt: Date.now() });
    }, BACKGROUND_CONTEXT);
  }

  async steer(key: string, message: string): Promise<SessionActionResult> {
    if (parseSessionKey(key) === undefined) {
      return {
        ok: false,
        error: `Invalid session key "${key}". Expected agent:<agent>:<session>.`,
      };
    }
    if (key === MAIN_SESSION_KEY) {
      return { ok: false, error: "Steering the main session is what a normal turn already does." };
    }
    const conversation = await this.conversationFor(key);
    if (conversation === undefined) return { ok: false, error: `Unknown session "${key}".` };
    try {
      await conversation.submit(
        {
          type: "input",
          content: message.trim(),
          requestId: `steer:${key}:${String(Date.now())}`,
          whenBusy: "steer",
        },
        BACKGROUND_CONTEXT,
      );
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    await this.updateState(key, { state: "running" });
    return { ok: true };
  }

  async close(key: string, options: { reason?: string } = {}): Promise<SessionActionResult> {
    if (key === MAIN_SESSION_KEY) {
      return { ok: false, error: "The main session cannot be closed." };
    }
    const conversation = await this.conversationFor(key);
    if (conversation === undefined) return { ok: false, error: `Unknown session "${key}".` };
    await conversation.abort(BACKGROUND_CONTEXT).catch(() => undefined);
    await this.updateState(key, {
      state: "done",
      lastSummary: options.reason?.trim() || "closed",
    });
    return { ok: true };
  }
}
