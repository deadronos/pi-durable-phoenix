import { removeWorktreeForImpl } from "./worktrees.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type TaskId } from "@earendil-works/pi-durable";
import { normalizeSessionPhase, MAIN_SESSION_KEY } from "@pi-phoenix/core";
import type { SessionManager } from "../sessions.ts";
import { releaseLease } from "./lease.ts";
import { SessionLeaseDoc, SessionsDoc } from "./state.ts";
import type { SessionActionResult } from "./types.ts";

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
