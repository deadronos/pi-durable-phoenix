import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  configure,
  type Conversation,
  type ConversationId,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import {
  sessionIsContinuable,
  MAIN_SESSION_KEY,
  parseSessionKey,
  withOriginMarker,
  type MessageOrigin,
} from "@pi-phoenix/core";
import { originEntry } from "../control-ui-provenance.ts";
import type { SessionManager } from "../sessions.ts";
import { budgetStopReason } from "./budget.ts";
import { isActive, leaseHeldByOther } from "./lease.ts";
import { SessionLeaseDoc, SessionsDoc } from "./state.ts";
import { taskMayResume } from "./supervisor-policy.ts";
import type { SessionActionResult, SessionContinueResult } from "./types.ts";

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
