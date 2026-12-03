import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, ROOT_CONVERSATION_ID, type TaskId } from "@earendil-works/pi-durable";
import {
  appendAuditEvent,
  resolveSessionSupervisorConfig,
  type SessionSupervisorConfig,
  normalizeSessionPhase,
  sessionActivityAt,
  sessionInFlightTools,
  type SessionRecord,
  withOriginMarker,
  type MessageOrigin,
} from "@pi-phoenix/core";

import { originEntry } from "../control-ui/provenance.ts";
import type { SessionManager } from "../sessions.ts";

import { isActive, LEASE_TTL_MS, releaseLease } from "./lease.ts";
import { admitReport } from "./reports.ts";
import { SessionLeaseDoc, SessionsDoc } from "./state.ts";
import {
  decideSupervisorAction,
  formatIdleDuration,
  nudgeText,
  taskMayResume,
  type DurableTaskStatus,
} from "./supervisor-policy.ts";

export function supervisorSettingsImpl(manager: SessionManager): SessionSupervisorConfig {
  return resolveSessionSupervisorConfig(manager.supervisorConfig());
}

export async function noteActivityImpl(
  manager: SessionManager,
  conversationId: ConversationId,
  delta: 0 | 1 | -1 = 0,
  uncertainTool?: string,
): Promise<void> {
  await manager.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const record = Object.values(doc.sessions).find((row) => row.conversationId === conversationId);
    if (record === undefined) return;
    const now = manager.clock();
    record.lastActivityAt = now;
    const recovery = record.restartRecovery;
    if (
      uncertainTool !== undefined &&
      recovery !== undefined &&
      recovery.taskId === record.taskId
    ) {
      if (!recovery.uncertainTools.includes(uncertainTool))
        recovery.uncertainTools.push(uncertainTool);
    }
    if (delta !== 0) {
      record.inFlightTools = Math.max(0, (record.inFlightTools ?? 0) + delta);
      // Real work resets the nudge count, so "nudged twice" is a statement about *this* idle
      // stretch rather than about the session's whole life (#126 review P1-2). Deliberately only
      // on tool activity: a model message is not progress — the nudge itself wakes the session and
      // produces one, so resetting on messages would nudge forever without ever reclaiming.
      record.nudges = 0;
      record.lastNudgedAt = null;
    }
    const lease = await tx.doc(SessionLeaseDoc);
    if (lease.lease.holder === record.key) {
      lease.lease.renewedAt = now;
      lease.lease.expiresAt = now + LEASE_TTL_MS;
    }
  }, BACKGROUND_CONTEXT);
}

export async function supervisorTickImpl(
  manager: SessionManager,
  nowMs: number = manager.clock(),
): Promise<{ nudged: string[]; reclaimed: string[] }> {
  const config = manager.supervisorSettings();
  if (!config.enabled) return { nudged: [], reclaimed: [] };
  // One pass at a time: a slow tick (harness inspection, reports) must not overlap the next one
  // and decide on the same snapshot twice.
  if (manager.supervisorRunning) return { nudged: [], reclaimed: [] };
  manager.supervisorRunning = true;
  try {
    return await manager.supervisorPass(config, nowMs);
  } finally {
    manager.supervisorRunning = false;
  }
}

export async function supervisorPassImpl(
  manager: SessionManager,
  config: SessionSupervisorConfig,
  nowMs: number,
): Promise<{ nudged: string[]; reclaimed: string[] }> {
  const sessions = await manager.readAll();
  const live = await manager.liveRunKeys(sessions);
  const nudged: string[] = [];
  const reclaimed: string[] = [];
  for (const record of Object.values(sessions)) {
    const action = decideSupervisorAction(
      { ...record, liveRun: live.has(record.key) },
      nowMs,
      config,
    );
    if (action.kind === "nudge") {
      if (await manager.nudgeSession(record.key, nowMs, action.idleMs)) nudged.push(record.key);
    } else if (action.kind === "reclaim") {
      if (await manager.reclaimSession(record.key, nowMs, action.reason)) {
        reclaimed.push(record.key);
      }
    }
  }
  await manager.alarmOnExpiredLease(sessions, nowMs);
  return { nudged, reclaimed };
}

export async function liveSessionsImpl(manager: SessionManager): Promise<Set<string>> {
  return manager.liveRunKeys(await manager.readAll());
}

export async function liveRunKeysImpl(
  manager: SessionManager,
  sessions: Record<string, SessionRecord>,
): Promise<Set<string>> {
  const inspection = await manager.harness.inspect(BACKGROUND_CONTEXT);
  const busy = new Set<ConversationId>();
  for (const submission of inspection.submissions) {
    if (submission.status === "placed") busy.add(submission.conversationId);
  }
  for (const task of inspection.tasks) {
    if (task.state.kind === "running") busy.add(task.record.conversationId);
  }
  const keys = new Set<string>();
  for (const record of Object.values(sessions)) {
    if (busy.has(record.conversationId)) keys.add(record.key);
  }
  return keys;
}

export async function nudgeSessionImpl(
  manager: SessionManager,
  key: string,
  nowMs: number,
  idleMs: number,
): Promise<boolean> {
  const record = await manager.get(key);
  if (record === undefined || record.state !== "running") return false;
  const conversation = await manager.harness.conversation(
    record.conversationId,
    BACKGROUND_CONTEXT,
  );
  if (conversation === undefined) return false;
  const attempt = (record.nudges ?? 0) + 1;
  const origin: MessageOrigin = { source: "system", reason: "session-supervisor" };
  try {
    await conversation.submit(
      {
        type: "input",
        content: withOriginMarker(nudgeText(idleMs), origin),
        requestId: `nudge:${key}:${String(attempt)}`,
        entry: originEntry(origin),
        whenBusy: "followUp",
      },
      BACKGROUND_CONTEXT,
    );
  } catch (error) {
    console.warn(
      `[pi-phoenix] Nudge of ${key} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
  const counted = await manager.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const current = doc.sessions[key];
    if (current === undefined || current.state !== "running") return false;
    current.nudges = attempt;
    current.lastNudgedAt = nowMs;
    return true;
  }, BACKGROUND_CONTEXT);
  if (!counted) return false;
  manager.auditSession("nudge", `Nudged ${key}: idle ${formatIdleDuration(idleMs)}`, {
    key,
    attempt,
    idleMs,
  });
  return true;
}

export async function reclaimSessionImpl(
  manager: SessionManager,
  key: string,
  nowMs: number,
  reason: string,
): Promise<boolean> {
  const config = manager.supervisorSettings();
  const main = await manager.harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
  const record = await manager.get(key);
  if (record === undefined || record.state !== "running") return false;
  const taskId = record.taskId;
  const conversation = await manager.harness.conversation(
    record.conversationId,
    BACKGROUND_CONTEXT,
  );
  // Read outside the commit: a harness read inside a commit waits for that commit's own line.
  const stillRunning = await manager.liveRunKeys(await manager.readAll());
  if (stillRunning.has(key)) return false;
  const reclaimed = await manager.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const current = doc.sessions[key];
    // Re-read inside the commit: the decision came from a snapshot taken before this pass, and the
    // session may have settled, started a tool call, or come back to life since (#126 review P1-3).
    if (current === undefined || current.state !== "running") return false;
    if (sessionInFlightTools(current) > 0) return false;
    if (nowMs - sessionActivityAt(current) < config.idleReclaimMs) return false;
    if (current.taskId !== null) {
      await admitReport(
        tx,
        main,
        {
          id: `${key}:task:${current.taskId}:reclaim`,
          key,
          status: "failed",
          summary: `Stopped: ${reason}`,
          createdAt: nowMs,
          deliveredAt: null,
        },
        nowMs,
      );
    }
    current.state = "failed";
    // A reclaim is a wedge, not a cap stop: it must not offer a resume (#141).
    current.continuable = false;
    current.lastError = reason;
    current.inFlightTools = 0;
    current.updatedAt = nowMs;
    normalizeSessionPhase(current);
    releaseLease(await tx.doc(SessionLeaseDoc), key);
    return true;
  }, BACKGROUND_CONTEXT);
  if (!reclaimed) return false;
  // Then stop the work itself. Both halves are needed and they are not interchangeable:
  // `abortTask` settles the task (its abort handler sees the row is no longer active and only
  // releases the lease), `conversation.abort({background: true})` withdraws queued inputs — the
  // nudge we just delivered, if any — and aborts live non-background work of the conversation.
  // The task is `background: true`, which is why it needs the explicit `abortTask` as well.
  if (taskId !== null) {
    await manager.harness
      .abortTask(Number(taskId) as TaskId, BACKGROUND_CONTEXT)
      .catch(() => undefined);
  }
  await conversation?.abort(BACKGROUND_CONTEXT, { background: true }).catch((error: unknown) => {
    console.error(`[pi-phoenix] Could not abort the run of reclaimed ${key}:`, error);
  });
  manager.auditSession("reclaim", `Reclaimed ${key}: ${reason}`, {
    key,
    reason,
    turns: record.turns,
    usedTokens: record.usedTokens,
    costUsd: record.costUsd,
  });
  return true;
}

export async function sweepOrphanedSessionsImpl(
  manager: SessionManager,
  reason = "interrupted by restart",
): Promise<{ swept: string[]; reports: number }> {
  if (!manager.supervisorSettings().enabled) return { swept: [], reports: 0 };
  const main = await manager.harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
  const active = Object.values(await manager.readAll()).filter((record) => isActive(record.state));
  const kept: SessionRecord[] = [];
  const orphaned: SessionRecord[] = [];
  for (const record of active) {
    if (taskMayResume(await manager.taskStatusOf(record))) kept.push(record);
    else orphaned.push(record);
  }
  const swept: string[] = [];
  let reports = 0;
  for (const candidate of orphaned) {
    const key = candidate.key;
    // One commit per row: an admission writes before the record does, and a commit may not read a
    // table after its first write — so the admit has to be the first write of its own commit.
    const sweptThisRow = await manager.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      const record = doc.sessions[key];
      // Re-read inside the commit: another boot phase may already have settled the row.
      if (record === undefined || !isActive(record.state) || record.taskId !== candidate.taskId) {
        return false;
      }
      const previous = record.state;
      const now = manager.clock();
      const continuable = record.kind === "task" || record.kind === "worker";
      if (record.taskId !== null || continuable) {
        await admitReport(
          tx,
          main,
          {
            id: `${record.key}:task:${record.taskId ?? `boot:${record.updatedAt}`}:sweep`,
            key: record.key,
            status: "interrupted",
            continuable,
            summary: `Stopped: ${reason} while ${previous}${continuable ? ". Use subagent_continue to resume this conversation." : ""}`,
            createdAt: now,
            deliveredAt: null,
          },
          now,
        );
        reports += 1;
      }
      record.state = "interrupted";
      record.continuable = continuable;
      normalizeSessionPhase(record);
      record.lastError = `${reason} while ${previous}`;
      record.inFlightTools = 0;
      record.updatedAt = now;
      releaseLease(await tx.doc(SessionLeaseDoc), record.key);
      return true;
    }, BACKGROUND_CONTEXT);
    if (sweptThisRow) swept.push(key);
  }
  if (swept.length > 0) {
    console.log(
      `[pi-phoenix] Swept ${String(swept.length)} orphaned session(s) as ${reason}: ${swept.join(", ")}`,
    );
  }
  // Nothing is executing yet at boot, so a kept row cannot have a tool in flight: clear the
  // counter a crashed process may have left behind. Otherwise one leaked increment exempts that
  // session from the supervisor forever (#130 re-review of P1-4).
  if (kept.length > 0) {
    await manager.harness.commit(async (tx) => {
      const sessions = await tx.doc(SessionsDoc);
      for (const previous of kept) {
        const record = sessions.sessions[previous.key];
        if (
          record === undefined ||
          !isActive(record.state) ||
          record.taskId === null ||
          record.taskId !== previous.taskId
        )
          continue;
        record.inFlightTools = 0;
        record.restartRecovery = {
          taskId: record.taskId,
          at: manager.clock(),
          uncertainTools:
            record.restartRecovery?.taskId === record.taskId
              ? record.restartRecovery.uncertainTools
              : [],
        };
      }
      return undefined;
    }, BACKGROUND_CONTEXT);
    for (const record of kept) {
      manager.auditSession(
        "restart-recovery",
        `Durable task recovered after restart for ${record.key}`,
        {
          key: record.key,
          taskId: record.taskId,
        },
      );
    }
  }
  return { swept, reports };
}

export async function updateStateImpl(
  manager: SessionManager,
  key: string,
  patch: Partial<Pick<SessionRecord, "state" | "lastSummary" | "lastError" | "continuable">>,
): Promise<void> {
  await manager.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const record = doc.sessions[key];
    if (record === undefined) return;
    Object.assign(record, patch, { updatedAt: Date.now() });
    // #52: `state` is authoritative; a phase may only outlive a write while busy.
    normalizeSessionPhase(record);
  }, BACKGROUND_CONTEXT);
}

export async function taskStatusOfImpl(
  manager: SessionManager,
  record: SessionRecord,
): Promise<DurableTaskStatus> {
  if (record.taskId === null) return "missing";
  const task = await manager.harness
    .getTask(Number(record.taskId) as TaskId, BACKGROUND_CONTEXT)
    .catch(() => undefined);
  return task === undefined ? "missing" : task.state.status;
}

export function auditSessionImpl(
  manager: SessionManager,
  action: string,
  summary: string,
  details: Record<string, unknown>,
): void {
  if (manager.auditPath === undefined) return;
  try {
    appendAuditEvent(manager.auditPath, {
      timestamp: new Date(manager.clock()).toISOString(),
      type: "session",
      summary,
      details: { action, ...details },
    });
  } catch {
    // The audit trail is a diagnostic; losing one line must not stop the supervisor.
  }
}

export async function alarmOnExpiredLeaseImpl(
  manager: SessionManager,
  sessions: Record<string, SessionRecord>,
  nowMs: number,
): Promise<void> {
  const lease = await manager.leaseStatus();
  if (lease.holder === null || lease.expiresAt > nowMs) return;
  const holder = sessions[lease.holder];
  if (holder === undefined || (holder.inFlightTools ?? 0) === 0) return;
  const alarmId = `${lease.holder}:${String(lease.expiresAt)}`;
  if (manager.raisedAlarms.has(alarmId)) return;
  manager.raisedAlarms.add(alarmId);
  const summary = `Staging lease of ${lease.holder} expired while ${String(holder.inFlightTools)} tool call(s) were in flight`;
  console.warn(`[pi-phoenix] ${summary}`);
  manager.auditSession("lease-stale", summary, {
    key: lease.holder,
    inFlightTools: holder.inFlightTools,
    expiresAt: lease.expiresAt,
  });
  const main = await manager.harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
  if (main === undefined) return;
  const text = [
    `⚠️ ${summary}.`,
    `That session is blocked on a tool call, not idle, so the supervisor will not reclaim it.`,
    `Its tools may still write to the staging slot while the lease is expired; the operator lever is \`subagent_lease_break\` once the call is known dead.`,
  ].join("\n");
  const origin: MessageOrigin = { source: "system", reason: "lease-stale" };
  await manager.harness
    .commit(async (tx) => {
      await main.admit(tx, {
        type: "input",
        content: withOriginMarker(text, origin),
        requestId: `lease-stale:${alarmId}`,
        entry: originEntry(origin),
        whenBusy: "followUp",
      });
    }, BACKGROUND_CONTEXT)
    .catch((error: unknown) => {
      console.error("[pi-phoenix] Could not raise the lease alarm:", error);
    });
}
