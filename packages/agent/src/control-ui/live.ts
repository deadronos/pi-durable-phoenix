import { type LiveState, type TaskId } from "@earendil-works/pi-durable";
import {
  type ControlUiLive,
  type ControlUiPendingApproval,
  redactAndClamp,
} from "@pi-phoenix/core";
import type { PendingApproval } from "../approvals.ts";

const TEXT_LIMIT = 4_096;
const LABEL_LIMIT = 256;
const LIVE_TOOL_LIMIT = 20;
const safeText = (text: string): string => redactAndClamp(text, TEXT_LIMIT);
const safeLabel = (text: string): string => redactAndClamp(text, LABEL_LIMIT);

export function projectControlUiLive(
  live: LiveState | undefined,
  approvalTasks: ReadonlySet<TaskId>,
  pending: readonly ControlUiPendingApproval[] = [],
): ControlUiLive {
  const slots = [...(live?.tools ?? []), ...(live?.nestedTools ?? [])];
  const retry = live?.generation?.retry ?? live?.compactions?.find((item) => item.retry)?.retry;
  const error =
    retry?.error ??
    live?.runFailure?.detail ??
    live?.runFailure?.reason ??
    live?.compactionFailure?.error;
  let status: ControlUiLive["status"] = "idle";
  if ((live?.compactions?.length ?? 0) > 0) status = "compacting";
  else if (
    slots.some(
      (slot) =>
        slot.status === "sleeping" && slot.taskId !== undefined && approvalTasks.has(slot.taskId),
    )
  )
    status = "approval";
  else if (retry !== undefined) status = "retrying";
  else if (
    slots.some((slot) => slot.status === "sleeping" || slot.status === "waiting") ||
    live?.generation?.deferred !== undefined ||
    live?.run?.afterRun !== undefined ||
    live?.run?.yield !== undefined
  )
    status = "waiting";
  else if (live?.run !== undefined) status = "running";

  return {
    status,
    ...(live?.run !== undefined ? { turn: live.run.turns + 1 } : {}),
    ...(live?.generation !== undefined ? { attempt: live.generation.attempt } : {}),
    ...(retry !== undefined ? { retryAt: retry.at } : {}),
    ...(error !== undefined ? { error: safeText(error) } : {}),
    ...(pending.length === 0
      ? {}
      : {
          approvals: pending.slice(0, 5).map((item) => ({
            requestId: safeLabel(item.requestId),
            toolName: safeLabel(item.toolName),
            summary: safeText(item.summary),
          })),
        }),
    tools: slots.slice(0, LIVE_TOOL_LIMIT).map((slot) => ({
      name: safeLabel(slot.name),
      status: slot.status,
      ...(slot.droppedLines !== undefined ? { droppedLines: slot.droppedLines } : {}),
    })),
  };
}

/**
 * `ApprovalsDoc` is one session-scoped document holding every conversation's pending approvals.
 * The Control UI shows one conversation, so project only approvals whose tool task appears in
 * that conversation's live state (#112): another session's approval must not be actionable here.
 */
export function conversationApprovals(
  live: LiveState | undefined,
  pending: readonly PendingApproval[],
): PendingApproval[] {
  const tasks = new Set<TaskId>();
  for (const slot of [...(live?.tools ?? []), ...(live?.nestedTools ?? [])]) {
    if (slot.taskId !== undefined) tasks.add(slot.taskId);
  }
  return pending.filter((approval) => tasks.has(approval.taskId));
}
