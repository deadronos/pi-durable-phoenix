import type { TaskId, Tx } from "@earendil-works/pi-durable";
import type { SessionRecord } from "@pi-phoenix/core";
import { decideLease, type SessionLease } from "./state.ts";

export const LEASE_TTL_MS = 120_000;
export const LEASE_RECHECK_MS = 15_000;
export const COMPLETED = {
  status: "terminal",
  outcome: { status: "completed", result: null },
} as const;

export function isActive(state: SessionRecord["state"]): boolean {
  return state === "running" || state === "waiting";
}

export function releaseLease(lease: { lease: SessionLease }, key: string): void {
  if (lease.lease.holder === key) {
    lease.lease = { holder: null, acquiredAt: 0, expiresAt: 0, renewedAt: 0 };
  }
}

export async function leaseHeldByOther(
  tx: Tx,
  lease: SessionLease,
  sessions: Record<string, SessionRecord>,
  key: string,
  now: number,
): Promise<boolean> {
  if (!decideLease(lease, key, now).ok) return true;
  if (lease.holder === null || lease.holder === key) return false;

  // A running task keeps the lease even if it takes longer than the stale-lease timeout.
  const owner = sessions[lease.holder];
  if (owner?.taskId == null) return false;
  const task = await tx.task(Number(owner.taskId) as TaskId);
  return task !== undefined && task.state.status !== "terminal";
}
