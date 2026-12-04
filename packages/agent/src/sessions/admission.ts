import { removeSessionWorktree } from "../worktrees.ts";
import { createWorktreeFor } from "./worktrees.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  configure,
  type ConversationId,
  ROOT_CONVERSATION_ID,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  ConversationPersonaDoc,
  ConversationRoleDoc,
  formatSessionKey,
  MAIN_SESSION_KEY,
  nextSessionKey,
  SESSION_AGENT,
  type SessionModelRef,
  type SessionRecord,
  slugifySessionName,
  WORKER_SESSION_KEY,
} from "@pi-phoenix/core";
import type { SessionManager } from "../sessions.ts";
import { isActive } from "./lease.ts";
import { SessionsDoc } from "./state.ts";
import { READ_ONLY_FORBIDDEN_TOOLS, SUBAGENT_FORBIDDEN_TOOLS, toolRegistrations } from "./tools.ts";
import type { ChatSessionInput, SpawnSessionInput } from "./types.ts";

/** `chat-<slug>`, then `chat-<slug>-2`, … within the persisted key pattern. */
function nextChatKey(sessions: Record<string, SessionRecord>, title: string): string {
  const base = formatSessionKey(SESSION_AGENT, `chat-${slugifySessionName(title, "chat")}`);
  if (sessions[base] === undefined) return base;
  for (let seq = 2; seq < 1_000; seq += 1) {
    const candidate = `${base}-${String(seq)}`;
    if (sessions[candidate] === undefined) return candidate;
  }
  return `${base}-${String(Date.now())}`;
}

export async function ensureMainImpl(
  manager: SessionManager,
  conversationId: ConversationId,
): Promise<SessionRecord> {
  const existing = await manager.get(MAIN_SESSION_KEY);
  if (existing !== undefined) return existing;
  const now = Date.now();
  const record: SessionRecord = {
    key: MAIN_SESSION_KEY,
    conversationId,
    parentKey: null,
    kind: "main",
    state: "idle",
    title: "main",
    task: "main session",
    persona: manager.defaultPersona,
    model: manager.defaultModel,
    createdAt: now,
    updatedAt: now,
    lastSummary: null,
    lastError: null,
    phase: null,
    lastCompactedAt: null,
    taskId: null,
    budgetTokens: null,
    usdBudget: null,
    maxTurns: null,
    usedTokens: 0,
    costUsd: 0,
    costKnown: true,
    turns: 0,
    lastActivityAt: now,
    inFlightTools: 0,
  };
  await manager.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    doc.sessions[MAIN_SESSION_KEY] = record;
  }, BACKGROUND_CONTEXT);
  return record;
}

export async function createWorkerConversationImpl(
  manager: SessionManager,
  tx: Tx,
  persona: string,
  model: SessionModelRef | null,
  owner?: TaskId,
  maxTurns?: number | null,
  readOnly?: boolean,
  cwd?: string,
): Promise<ConversationId> {
  const removedTools = [
    ...toolRegistrations(manager.registry, SUBAGENT_FORBIDDEN_TOOLS),
    ...(readOnly === true ? toolRegistrations(manager.registry, READ_ONLY_FORBIDDEN_TOOLS) : []),
  ];
  const { id } = await tx.createConversation({
    ownership: owner === undefined ? { kind: "ownerless" } : { kind: "task", taskId: owner },
  });
  await configure(tx, id, {
    // A session with its own worktree runs there, not in the shared staging slot (#158).
    cwd: cwd ?? manager.stagingDir,
    ...(model === null ? {} : { model }),
    ...(removedTools.length === 0 ? {} : { tools: { remove: removedTools } }),
    // #114: the cap the row promises must also bound turns *inside* one run. The task phase only
    // checks it between runs, so a subagent with `maxTurns: 2` could take fifty tool rounds in a
    // single run. Only `spawn` knows the cap at creation time; `spawnWarm` reconfigures instead.
    ...(maxTurns === undefined || maxTurns === null ? {} : { maxTurns }),
  });
  const role = await tx.doc(ConversationRoleDoc, id);
  role.role = "owner";
  role.userId = manager.ownerUserId;
  (await tx.doc(ConversationPersonaDoc, id)).name = persona;
  return id;
}

export async function createChatImpl(
  manager: SessionManager,
  input: ChatSessionInput = {},
): Promise<SessionRecord> {
  const title = input.title?.trim() || "New chat";
  const persona = input.persona?.trim() || manager.defaultPersona;
  const model = input.model === undefined ? manager.defaultModel : input.model;
  return manager.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const key = nextChatKey(doc.sessions, title);
    const conversationId = await manager.createWorkerConversation(tx, persona, model);
    const now = Date.now();
    const record: SessionRecord = {
      key,
      conversationId,
      parentKey: MAIN_SESSION_KEY,
      kind: "chat",
      state: "idle",
      phase: null,
      title,
      task: "",
      persona,
      model,
      createdAt: now,
      updatedAt: now,
      lastSummary: null,
      lastError: null,
      lastCompactedAt: null,
      taskId: null,
      budgetTokens: null,
      usdBudget: null,
      maxTurns: null,
      usedTokens: 0,
      costUsd: 0,
      costKnown: true,
      turns: 0,
      lastActivityAt: now,
      inFlightTools: 0,
    };
    doc.sessions[key] = record;
    return record;
  }, BACKGROUND_CONTEXT);
}

function assertConcurrencyCapacity(
  sessions: Record<string, SessionRecord>,
  maxConcurrent: number,
): void {
  const active = Object.values(sessions).filter(
    (session) => session.kind !== "main" && isActive(session.state),
  );
  if (active.length >= maxConcurrent) {
    throw new Error(
      `Concurrency cap reached (${String(active.length)}/${String(maxConcurrent)} subagents active). Close one with subagent_close first.`,
    );
  }
}

export async function spawnImpl(
  manager: SessionManager,
  input: SpawnSessionInput,
): Promise<SessionRecord> {
  const task = input.task.trim();
  if (task === "") throw new Error("A subagent task description is required.");

  const slug = input.slug?.trim() || slugifySessionName(input.title ?? task);
  const persona = input.persona?.trim() || manager.defaultPersona;
  const model = input.model === undefined ? manager.defaultModel : input.model;
  // Created before the commit so a failure to branch fails the spawn (and says why) rather than
  // leaving a session whose cwd does not exist; removed again if the commit refuses the session.
  const worktreePath = input.worktree === true ? await createWorktreeFor(manager, slug) : undefined;

  const spawned = await manager.harness
    .commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      assertConcurrencyCapacity(doc.sessions, manager.maxConcurrent);
      const key = nextSessionKey(doc.sessions, SESSION_AGENT, slug);
      const taskId = await tx.createTask(
        manager.subagentTask,
        { key },
        {
          conversationId: ROOT_CONVERSATION_ID,
          ownership: { kind: "conversation" },
          background: true,
        },
      );
      const conversationId = await manager.createWorkerConversation(
        tx,
        persona,
        model,
        taskId,
        input.maxTurns,
        input.readOnly,
        // A session with its own worktree runs there from its first turn (#158).
        worktreePath,
      );
      const now = Date.now();
      const record: SessionRecord = {
        key,
        conversationId,
        parentKey: MAIN_SESSION_KEY,
        kind: "task",
        state: "running",
        phase: "awaiting-run",
        title: input.title?.trim() || task.slice(0, 80),
        task,
        persona,
        model,
        createdAt: now,
        updatedAt: now,
        lastSummary: null,
        lastError: null,
        lastCompactedAt: null,
        taskId: String(taskId),
        budgetTokens: input.budgetTokens ?? null,
        usdBudget: input.usdBudget ?? null,
        maxTurns: input.maxTurns ?? null,
        ...(input.readOnly === true ? { readOnly: true } : {}),
        ...(worktreePath === undefined ? {} : { worktreePath }),
        usedTokens: 0,
        costUsd: 0,
        costKnown: true,
        turns: 0,
        lastActivityAt: now,
        inFlightTools: 0,
      };
      doc.sessions[key] = record;
      return record;
    }, BACKGROUND_CONTEXT)
    .catch(async (error: unknown) => {
      // The worktree exists but no session owns it: remove it now, or it becomes exactly the orphan
      // the boot sweep has to guess about. Never forced — nothing has written to it yet, so a refusal
      // here means something unexpected wrote there and that is worth keeping.
      if (worktreePath !== undefined) {
        const cleanup = await removeSessionWorktree({ path: worktreePath }).catch(() => undefined);
        if (cleanup?.removed !== true) {
          manager.auditSession(
            "worktree-kept",
            `Kept a worktree from a refused spawn: ${cleanup?.reason ?? "removal failed"}`,
            { path: worktreePath },
          );
        }
      }
      throw error;
    });
  return spawned;
}

export async function ensureWarmWorkerImpl(manager: SessionManager): Promise<SessionRecord> {
  return manager.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const existing = doc.sessions[WORKER_SESSION_KEY];
    if (existing !== undefined) return { ...existing };
    const conversationId = await manager.createWorkerConversation(
      tx,
      manager.defaultPersona,
      manager.defaultModel,
    );
    const now = Date.now();
    const record: SessionRecord = {
      key: WORKER_SESSION_KEY,
      conversationId,
      parentKey: MAIN_SESSION_KEY,
      kind: "worker",
      state: "idle",
      phase: null,
      title: "warm worker",
      task: "",
      persona: manager.defaultPersona,
      model: manager.defaultModel,
      createdAt: now,
      updatedAt: now,
      lastSummary: null,
      lastError: null,
      lastCompactedAt: null,
      taskId: null,
      budgetTokens: null,
      usdBudget: null,
      maxTurns: null,
      usedTokens: 0,
      costUsd: 0,
      costKnown: true,
      turns: 0,
      lastActivityAt: now,
      inFlightTools: 0,
    };
    doc.sessions[WORKER_SESSION_KEY] = record;
    return record;
  }, BACKGROUND_CONTEXT);
}

export async function spawnWarmImpl(
  manager: SessionManager,
  input: SpawnSessionInput,
): Promise<SessionRecord> {
  const task = input.task.trim();
  if (task === "") throw new Error("A subagent task description is required.");
  await manager.ensureWarmWorker();
  const now = Date.now();
  return manager.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const current = doc.sessions[WORKER_SESSION_KEY];
    if (current === undefined) throw new Error("Warm worker row disappeared.");
    if (isActive(current.state)) {
      throw new Error(
        `The warm worker is busy (${current.key}); use subagent_spawn for a parallel task.`,
      );
    }
    assertConcurrencyCapacity(doc.sessions, manager.maxConcurrent);
    const taskId = await tx.createTask(
      manager.subagentTask,
      { key: current.key },
      {
        conversationId: current.conversationId,
        ownership: { kind: "conversation" },
        background: true,
      },
    );
    // The warm conversation outlives the task, so its run cap has to be re-applied per run (#114).
    await configure(tx, current.conversationId, { maxTurns: input.maxTurns ?? null });
    const updated: SessionRecord = {
      ...current,
      task,
      state: "running",
      phase: "awaiting-run",
      taskId: String(taskId),
      budgetTokens: input.budgetTokens ?? null,
      usdBudget: input.usdBudget ?? null,
      maxTurns: input.maxTurns ?? null,
      // Per-run accounting (#114): `usedTokens`/`costUsd` are what the budget check reads when the
      // run starts, so carrying the previous run's totals over failed the second warm task
      // immediately with "token budget exhausted". `compactedUsageTokens` stays: it is a context
      // watermark, not run accounting. Note `UsageDoc` is cumulative per conversation, so after a
      // run these fields report the conversation total again — a residual of the shared
      // conversation, not of this reset.
      usedTokens: 0,
      costUsd: 0,
      costKnown: true,
      turns: 0,
      lastActivityAt: now,
      inFlightTools: 0,
      // A reused worker starts a new task: nothing about the previous idle stretch applies.
      nudges: 0,
      lastNudgedAt: null,
      lastSummary: null,
      lastError: null,
      // A fresh task on the warm worker: whatever the previous run left paused does not apply (#141).
      continuable: false,
      updatedAt: now,
    };
    // A warm run is never read-only: the same conversation is reused for a writing task next, and
    // skipping the write lease is only safe when the task itself promised not to write.
    if (current.readOnly === true) delete updated.readOnly;
    doc.sessions[current.key] = updated;
    return updated;
  }, BACKGROUND_CONTEXT);
}
