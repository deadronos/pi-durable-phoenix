import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import {
  normalizeSessionPhase,
  normalizeSessionPhases,
  type SessionPrunePlan,
  type SessionRecord,
} from "@pi-phoenix/core";

import type { SessionManager } from "../sessions.ts";

import { isActive } from "./lease.ts";
import { reportSubmission } from "./reports.ts";
import { planSessionPrune, SessionLeaseDoc, SubagentReportsDoc, SessionsDoc } from "./state.ts";

import type { SessionIo } from "./types.ts";

export async function listImpl(manager: SessionManager): Promise<SessionRecord[]> {
  const sessions = await manager.readAll();
  return Object.values(sessions).toSorted((a, b) => b.updatedAt - a.updatedAt);
}

export async function getImpl(
  manager: SessionManager,
  key: string,
): Promise<SessionRecord | undefined> {
  const sessions = await manager.readAll();
  return sessions[key];
}

export async function readAllImpl(manager: SessionManager): Promise<Record<string, SessionRecord>> {
  const doc = await manager.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);
  return doc?.sessions ?? {};
}

export async function recoverReportsImpl(manager: SessionManager): Promise<void> {
  const main = await manager.harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
  if (main === undefined) return;
  const doc = await manager.harness.snapshot(SubagentReportsDoc, BACKGROUND_CONTEXT);
  for (const [id, report] of Object.entries(doc?.reports ?? {})) {
    if (report.deliveredAt !== null) continue;
    await manager.harness.commit(async (tx) => {
      const reports = await tx.doc(SubagentReportsDoc);
      const pending = reports.reports[id];
      if (pending?.deliveredAt !== null) return;
      // A runtime that already sent the report used the same request ID.
      await main.admit(tx, reportSubmission(pending));
      pending.deliveredAt = Date.now();
    }, BACKGROUND_CONTEXT);
  }
}

export async function normalizePhasesImpl(manager: SessionManager): Promise<string[]> {
  let repaired: string[] = [];
  await manager.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    repaired = normalizeSessionPhases(doc.sessions);
  }, BACKGROUND_CONTEXT);
  if (repaired.length > 0) {
    console.log(
      `[pi-phoenix] Cleared stale session phase on ${String(repaired.length)} row(s): ${repaired.join(", ")}`,
    );
  }
  return repaired;
}

export async function sessionKeyForConversationImpl(
  manager: SessionManager,
  conversationId: ConversationId,
  io?: SessionIo,
): Promise<string | null> {
  const sessions = io === undefined ? await manager.readAll() : await io.snapshotSessions();
  const record = Object.values(sessions).find((row) => row.conversationId === conversationId);
  return record?.key ?? null;
}

export async function breakLeaseImpl(
  manager: SessionManager,
  reason = "force-released by operator",
): Promise<{ released: string | null }> {
  return manager.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionLeaseDoc);
    const holder = doc.lease.holder;
    if (holder === null) return { released: null };
    const sessions = await tx.doc(SessionsDoc);
    const record = sessions.sessions[holder];
    if (record !== undefined) {
      record.lastError = `staging lease ${reason}`;
      record.updatedAt = Date.now();
    }
    doc.lease = { holder: null, acquiredAt: 0, expiresAt: 0, renewedAt: 0 };
    return { released: holder };
  }, BACKGROUND_CONTEXT);
}

export async function leaseStatusImpl(
  manager: SessionManager,
): Promise<{ holder: string | null; expiresAt: number }> {
  const doc = await manager.harness.snapshot(SessionLeaseDoc, BACKGROUND_CONTEXT);
  return { holder: doc?.lease.holder ?? null, expiresAt: doc?.lease.expiresAt ?? 0 };
}

export async function maybeCompactImpl(
  manager: SessionManager,
  key: string,
  options: { force?: boolean } = {},
): Promise<boolean> {
  const record = await manager.get(key);
  if (record === undefined || record.kind === "main") return false;
  if (isActive(record.state)) return false;
  if (options.force !== true && record.kind !== "worker") return false;
  if (record.usedTokens - (record.compactedUsageTokens ?? 0) < manager.compactionThresholdTokens) {
    return false;
  }
  const conversation = await manager.conversationFor(key);
  if (conversation === undefined) return false;
  const taskId = await conversation.compact(
    "Summarize what this worker accomplished, the files it touched and anything left unfinished.",
    BACKGROUND_CONTEXT,
  );
  const { state } = await manager.harness.waitForTask(taskId, BACKGROUND_CONTEXT);
  if (state.outcome.status !== "completed") return false;
  const { entryId, submissionId } = state.outcome.result;
  if (entryId === undefined) {
    if (submissionId === undefined) return false;
    const submission = await manager.harness.submission(submissionId, BACKGROUND_CONTEXT);
    if ((await submission?.wait(BACKGROUND_CONTEXT))?.status !== "done") return false;
  }
  return manager.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const current = doc.sessions[key];
    if (current?.conversationId !== record.conversationId) return false;
    current.lastCompactedAt = Date.now();
    current.compactedUsageTokens = Math.max(current.compactedUsageTokens ?? 0, record.usedTokens);
    current.updatedAt = current.lastCompactedAt;
    return true;
  }, BACKGROUND_CONTEXT);
}

export async function pruneSessionsImpl(
  manager: SessionManager,
  options: { dryRun?: boolean } = {},
  hooks: { beforeCommit?: () => void | Promise<void> } = {},
): Promise<{
  plan: SessionPrunePlan;
  applied: boolean;
}> {
  if (options.dryRun === true) {
    const sessions = await manager.readAll();
    const plan = planSessionPrune(sessions, Date.now(), manager.retention());
    return { plan, applied: false };
  }
  await hooks.beforeCommit?.();

  const plan = await manager.harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const now = Date.now();
    const currentPlan = planSessionPrune(doc.sessions, now, manager.retention());
    for (const key of currentPlan.archive) {
      const record = doc.sessions[key];
      if (record === undefined) throw new Error(`Missing session to archive: ${key}`);
      record.state = "archived";
      normalizeSessionPhase(record);
      record.updatedAt = now;
    }
    const deletedKeys = new Set(currentPlan.delete);
    for (const key of deletedKeys) delete doc.sessions[key];
    if (deletedKeys.size > 0) {
      // Reports of deleted sessions go too, so the queue cannot grow on ghosts.
      const reportsDoc = await tx.doc(SubagentReportsDoc);
      for (const [id, report] of Object.entries(reportsDoc.reports)) {
        if (deletedKeys.has(report.key)) delete reportsDoc.reports[id];
      }
    }
    return currentPlan;
  }, BACKGROUND_CONTEXT);
  return { plan, applied: true };
}
