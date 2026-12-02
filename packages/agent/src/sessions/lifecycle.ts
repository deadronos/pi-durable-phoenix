import { removeSessionWorktree } from "../worktrees.ts";
import { createWorktreeFor, removeWorktreeForImpl } from "./worktrees.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  configure,
  type Conversation,
  type ConversationId,
  ROOT_CONVERSATION_ID,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  taskMayResume,
  normalizeSessionPhase,
  sessionIsContinuable,
  SessionLeaseDoc,
  ConversationPersonaDoc,
  ConversationRoleDoc,
  formatSessionKey,
  MAIN_SESSION_KEY,
  nextSessionKey,
  parseSessionKey,
  SESSION_AGENT,
  type SessionModelRef,
  type SessionRecord,
  SessionsDoc,
  slugifySessionName,
  WORKER_SESSION_KEY,
  withOriginMarker,
  type MessageOrigin,
} from "@pi-phoenix/core";

import { originEntry } from "../control-ui-provenance.ts";
import type { SessionManager } from "../sessions.ts";
import { budgetStopReason } from "./budget.ts";
import { isActive, leaseHeldByOther, releaseLease } from "./lease.ts";

import { READ_ONLY_FORBIDDEN_TOOLS, SUBAGENT_FORBIDDEN_TOOLS, toolRegistrations } from "./tools.ts";
import type {
  ChatSessionInput,
  SessionActionResult,
  SessionContinueResult,
  SpawnSessionInput,
} from "./types.ts";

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
      const active = Object.values(doc.sessions).filter(
        (session) => session.kind !== "main" && isActive(session.state),
      );
      if (active.length >= manager.maxConcurrent) {
        throw new Error(
          `Concurrency cap reached (${String(active.length)}/${String(manager.maxConcurrent)} subagents active). Close one with subagent_close first.`,
        );
      }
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

export async function conversationForImpl(
  manager: SessionManager,
  key: string,
): Promise<Conversation | undefined> {
  const record = await manager.get(key);
  if (record === undefined) return undefined;
  return manager.harness.conversation(record.conversationId, BACKGROUND_CONTEXT);
}

export async function steerImpl(
  manager: SessionManager,
  key: string,
  message: string,
  fromConversationId?: ConversationId,
): Promise<SessionActionResult> {
  if (parseSessionKey(key) === undefined) {
    return {
      ok: false,
      error: `Invalid session key "${key}". Expected agent:<agent>:<session>.`,
    };
  }
  if (key === MAIN_SESSION_KEY) {
    return { ok: false, error: "Steering the main session is what a normal turn already does." };
  }
  const conversation = await manager.conversationFor(key);
  if (conversation === undefined) return { ok: false, error: `Unknown session "${key}".` };
  const target = await manager.get(key);
  const fromKey =
    fromConversationId === undefined
      ? null
      : await manager.sessionKeyForConversation(fromConversationId);
  const isOwnerTurn =
    fromConversationId === undefined || fromConversationId === ROOT_CONVERSATION_ID;
  if (!isOwnerTurn && fromKey === null) {
    return {
      ok: false,
      error: "This conversation is not a registered session, so it cannot steer another one.",
    };
  }
  // A session may only steer a session that is *running*; waking an idle one is `session_send`'s
  // job, and `whenBusy: "steer"` on an idle conversation would place an ordinary input and run it.
  // The owner keeps the old behaviour: `/agent <key> <message>` is an intentional wake.
  if (!isOwnerTurn && (target === undefined || !isActive(target.state))) {
    return {
      ok: false,
      error: `Session "${key}" is not running (${target?.state ?? "unknown"}). Use session_send to leave it a message instead.`,
    };
  }
  const origin: MessageOrigin = isOwnerTurn
    ? { source: "browser" }
    : { source: "subagent", sessionKey: fromKey ?? "agent:unknown" };
  try {
    await conversation.submit(
      {
        type: "input",
        content: isOwnerTurn
          ? message.trim()
          : withOriginMarker(
              `Steer from ${fromKey ?? "another session"}:\n${message.trim()}`,
              origin,
            ),
        requestId: `steer:${key}:${String(Date.now())}`,
        ...(isOwnerTurn ? {} : { entry: originEntry(origin) }),
        whenBusy: "steer",
      },
      BACKGROUND_CONTEXT,
    );
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  // A steer starts a run on a row that may have been *paused* (`continuable: true`, #141). The
  // flag has to die with the pause: while it lingers on a `running` row, `continueSession()` will
  // happily start a second run on a session that is already executing.
  await manager.updateState(key, { state: "running", continuable: false });
  return { ok: true };
}

export async function continueSessionImpl(
  manager: SessionManager,
  key: string,
): Promise<SessionContinueResult> {
  if (parseSessionKey(key) === undefined) {
    return {
      ok: false,
      error: `Invalid session key "${key}". Expected agent:<agent>:<session>.`,
    };
  }
  if (key === MAIN_SESSION_KEY) {
    return {
      ok: false,
      error: "The main session has no durable task to continue — a normal turn already resumes it.",
    };
  }
  const record = await manager.get(key);
  if (record === undefined) return { ok: false, error: `Unknown session "${key}".` };
  if (!sessionIsContinuable(record)) {
    return {
      ok: false,
      error: `Session "${key}" is not resumable (state ${record.state}). Only interrupted sessions and sessions paused at the tool-round cap can continue.`,
    };
  }
  // A pause is only resumable when nothing else can still settle the row: a task that is parked,
  // sleeping or completing would race the new run for the same lease and the same conversation.
  const status = await manager.taskStatusOf(record);
  if (taskMayResume(status)) {
    return {
      ok: false,
      error: `Session "${key}" still has a ${status} durable task; wait for it to settle before resuming.`,
    };
  }
  const conversation = await manager.conversationFor(key);
  if (conversation === undefined) {
    return { ok: false, error: `Session "${key}" has no conversation to resume.` };
  }
  const now = manager.clock();
  const outcome = await manager.harness.commit(async (tx): Promise<SessionContinueResult> => {
    const sessions = await tx.doc(SessionsDoc);
    const current = sessions.sessions[key];
    // Re-read inside the commit: the row may have been closed, pruned or settled since the reads above.
    if (current === undefined) return { ok: false, error: `Unknown session "${key}".` };
    if (!sessionIsContinuable(current)) {
      return {
        ok: false,
        error: `Session "${key}" is not resumable anymore (state ${current.state}).`,
      };
    }
    // The warm worker's conversation is reused across tasks, so its accounting is per run, not
    // per conversation (#114). A resume without the reset would read the previous task's
    // cumulative usage against this run's budget and refuse a session that has nothing wrong with
    // it, and the previous task's round cap would apply to the resumed run.
    //
    // It is applied to a *view* first and only written after every gate below has passed: a
    // `harness.commit` callback commits whatever it returns (only a throw discards), so mutating
    // `current` before the budget/lease/concurrency refusals would let a refused resume zero the
    // accounting of the row it refused to touch (#144 review P1-1).
    const resetWorker = current.kind === "worker";
    const gated = resetWorker
      ? { ...current, usedTokens: 0, costUsd: 0, costKnown: true }
      : current;
    const budgetStop = budgetStopReason(gated, manager.budgetDefaults);
    if (budgetStop !== null) {
      return { ok: false, error: `Cannot resume "${key}": ${budgetStop}.` };
    }
    const lease = await tx.doc(SessionLeaseDoc);
    if (
      current.readOnly !== true &&
      (await leaseHeldByOther(tx, lease.lease, sessions.sessions, key, now))
    ) {
      return {
        ok: false,
        error: `Cannot resume "${key}": the staging lease is held by ${lease.lease.holder ?? "another session"}. Wait for it to finish, or clear a wedged one with subagent_lease_break.`,
      };
    }
    const active = Object.values(sessions.sessions).filter(
      (row) => row.kind !== "main" && isActive(row.state),
    );
    if (active.length >= manager.maxConcurrent) {
      return {
        ok: false,
        error: `Cannot resume "${key}": concurrency cap reached (${String(active.length)}/${String(manager.maxConcurrent)} sessions active). Close one with subagent_close first.`,
      };
    }
    const taskId = await tx.createTask(
      manager.subagentTask,
      { key, resume: true },
      {
        conversationId: ROOT_CONVERSATION_ID,
        ownership: { kind: "conversation" },
        background: true,
      },
    );
    if (resetWorker) {
      await configure(tx, current.conversationId, { maxTurns: current.maxTurns ?? null });
      current.usedTokens = 0;
      current.costUsd = 0;
      current.costKnown = true;
    }
    current.taskId = String(taskId);
    current.state = "running";
    current.phase = "awaiting-run";
    current.continuable = false;
    current.lastError = null;
    current.inFlightTools = 0;
    // A resumed run has not been idle since "forever": the supervisor's nudge count belongs to the
    // previous run and would otherwise let it reclaim this one at its first idle window.
    current.nudges = 0;
    current.lastNudgedAt = null;
    current.lastActivityAt = now;
    current.updatedAt = now;
    return { ok: true, record: { ...current } };
  }, BACKGROUND_CONTEXT);
  if (outcome.ok) {
    manager.auditSession(
      "continue",
      `Resumed ${key} after ${record.state === "interrupted" ? "a restart" : "a turn-limit stop"}`,
      {
        key,
        taskId: outcome.record.taskId,
        turns: outcome.record.turns,
        usedTokens: outcome.record.usedTokens,
        costUsd: outcome.record.costUsd,
      },
    );
  }
  return outcome;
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

export async function closeImpl(
  manager: SessionManager,
  key: string,
  options: { reason?: string } = {},
  hooks: { afterRead?: () => void | Promise<void> } = {},
): Promise<SessionActionResult> {
  if (key === MAIN_SESSION_KEY) {
    return { ok: false, error: "The main session cannot be closed." };
  }
  // A `subagent_continue` can replace the row's task between the read and the commit (#141
  // review). One retry converges: the second read sees the new `taskId` and closes *that* task.
  // Only a session that keeps being resumed loses the race twice, and that is an owner action
  // which is already gated and audit-logged, so reporting it honestly is enough.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const record = await manager.get(key);
    const conversation =
      record === undefined
        ? undefined
        : await manager.harness.conversation(record.conversationId, BACKGROUND_CONTEXT);
    if (record === undefined || conversation === undefined) {
      return { ok: false, error: `Unknown session "${key}".` };
    }
    if (record.taskId !== null) {
      const taskId = Number(record.taskId) as TaskId;
      const task = await manager.harness.getTask(taskId, BACKGROUND_CONTEXT);
      if (task !== undefined && task.state.status !== "terminal") {
        await manager.harness.abortTask(taskId, BACKGROUND_CONTEXT);
      }
    }
    await conversation.abort(BACKGROUND_CONTEXT, { background: true });
    await hooks.afterRead?.();
    const closed = await manager.harness.commit(async (tx) => {
      const current = (await tx.doc(SessionsDoc)).sessions[key];
      // The row moved under us: reporting success would claim a session is closed while its new
      // run keeps going. Return false so the loop re-reads and closes the task that is there now.
      if (current?.taskId !== record.taskId || current.conversationId !== record.conversationId)
        return false;
      releaseLease(await tx.doc(SessionLeaseDoc), key);
      current.state = "done";
      current.continuable = false;
      normalizeSessionPhase(current);
      current.lastSummary = options.reason?.trim() || "closed";
      current.lastError = null;
      current.updatedAt = Date.now();
      return true;
    }, BACKGROUND_CONTEXT);
    if (closed) {
      // Closing is the explicit "I am done with this checkout" action, so it may discard: the result
      // says whether it did, and which paths, so nothing is lost silently (#158).
      const worktree = await removeWorktreeForImpl(manager, record, {
        force: true,
        reason: "after close",
      });
      return { ok: true, ...(worktree === undefined ? {} : { worktree }) };
    }
  }
  // Report what is actually observable rather than the state this call assumed.
  const fresh = await manager.get(key);
  return {
    ok: false,
    error: `Session "${key}" was not closed: it is now ${fresh?.state ?? "unknown"} (task ${fresh?.taskId ?? "none"}). A resume replaced its task while close was running; its run was interrupted, so try again once it settles.`,
  };
}
