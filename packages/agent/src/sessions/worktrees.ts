import { basename } from "node:path";
import type { SessionRecord } from "@pi-phoenix/core";

import {
  createSessionWorktree,
  discoverRepoDir,
  nextWorktreeDir,
  removeSessionWorktree,
  sweepSessionWorktrees,
  type WorktreeSweepResult,
} from "../worktrees.ts";
import type { SessionActionResult, SessionWorktreesOptions } from "./types.ts";

/**
 * Per-session git worktrees (#158), split out of `lifecycle.ts` like the rest of the session
 * machinery (#122).
 *
 * The write lease serialises *writes*; it never serialised branch switches or test runs, so two
 * repo-writing sessions on one checkout collided repeatedly. A worktree per session fixes the
 * resource that was actually shared. These functions are the manager side: where worktrees live, how
 * they are named, and what happens to them when a session closes, settles or disappears.
 */
export interface SessionWorktreePort {
  readonly worktrees: SessionWorktreesOptions | undefined;
  auditSession(action: string, summary: string, details: Record<string, unknown>): void;
  get(key: string): Promise<SessionRecord | undefined>;
  readAll(): Promise<Record<string, SessionRecord>>;
}

export type WorktreeActionResult = NonNullable<SessionActionResult["worktree"]>;

/**
 * The checkout a session worktree branches from.
 *
 * Configured, else discovered as `<workspaceDir>/pi-durable-phoenix` (or the workspace itself when
 * it is a repo). A missing repo is an error, not a silent downgrade: a session promised its own
 * checkout that silently got the shared one is exactly the collision this feature removes.
 */
export function worktreeRepoDirImpl(manager: SessionWorktreePort): string {
  const repoDir = manager.worktrees?.repoDir ?? discoverRepoDir(manager.worktrees?.workspaceDir);
  if (repoDir === undefined) {
    throw new Error(
      "worktree: true needs a git checkout to branch from. Set PHOENIX_WORKSPACE_DIR (with the clone at <workspace>/pi-durable-phoenix) or pass SessionManagerOptions.worktrees.repoDir.",
    );
  }
  return repoDir;
}

/** Create this session's worktree, or fail with a message the caller can act on. */
export async function createWorktreeFor(
  manager: SessionWorktreePort,
  slug: string,
): Promise<string> {
  const options = manager.worktrees;
  if (options === undefined) {
    throw new Error(
      "worktree: true is not available in this runtime (no workspace configured). Spawn without it, or configure PHOENIX_WORKSPACE_DIR.",
    );
  }
  // Name the directory (and branch) after the slug, deduplicated on disk: two sessions may share a
  // slug, and the second one must not fail or reuse the first one's checkout.
  const dirName = basename(nextWorktreeDir(options.rootDir, slug));
  const created = await createSessionWorktree({
    repoDir: worktreeRepoDirImpl(manager),
    branch: `session/${dirName}`,
    slug: dirName,
    rootDir: options.rootDir,
  });
  return created.path;
}

/**
 * Remove a session's worktree, if it has one.
 *
 * `force` is only for an explicit close: a settle that finds uncommitted work keeps the tree and
 * audits why, because a session that stopped mid-edit is not a session nobody wants.
 */
export async function removeWorktreeForImpl(
  manager: SessionWorktreePort,
  record: Pick<SessionRecord, "key" | "worktreePath">,
  options: { force?: boolean; reason: string },
): Promise<WorktreeActionResult | undefined> {
  const path = record.worktreePath;
  if (path === undefined) return undefined;
  const removal = await removeSessionWorktree({
    path,
    ...(options.force === true ? { force: true } : {}),
  }).catch((error: unknown) => ({
    removed: false,
    discarded: [] as string[],
    reason: error instanceof Error ? error.message : String(error),
  }));
  if (removal.removed && removal.discarded.length > 0) {
    manager.auditSession(
      "worktree-discarded",
      `Removed the worktree of ${record.key} with uncommitted work (${String(removal.discarded.length)} path(s)): ${removal.discarded.slice(0, 5).join(", ")}`,
      { key: record.key, path },
    );
  } else if (!removal.removed) {
    manager.auditSession(
      "worktree-kept",
      `Kept the worktree of ${record.key} ${options.reason}: ${removal.reason ?? "unknown reason"}`,
      { key: record.key, path },
    );
  }
  return { path, ...removal };
}

/**
 * Remove a settled session's worktree, keeping it while the row can still be resumed and when it
 * holds uncommitted work (#158).
 */
export async function releaseWorktreeImpl(
  manager: SessionWorktreePort,
  key: string,
): Promise<void> {
  const record = await manager.get(key);
  if (record?.worktreePath === undefined) return;
  // Busy, or resumable: either way the checkout is still this session's working directory.
  if (record.state === "running" || record.state === "waiting") return;
  // Any resumable row keeps its checkout, whatever state it is parked in: `subagent_continue`
  // would otherwise resume into a cwd that no longer exists.
  if (record.continuable === true) return;
  await removeWorktreeForImpl(manager, record, { reason: "after the session settled" });
}

/**
 * Boot sweep for worktrees whose session is gone — the silent disk-filler. Independent of the
 * supervisor switch: this is filesystem hygiene, not a session-state machine.
 */
export async function sweepWorktreesImpl(
  manager: SessionWorktreePort,
): Promise<WorktreeSweepResult | undefined> {
  const options = manager.worktrees;
  if (options === undefined) return undefined;
  const repoDir = options.repoDir ?? discoverRepoDir(options.workspaceDir);
  if (repoDir === undefined) return undefined;
  const livePaths = Object.values(await manager.readAll())
    .filter((record) => record.state !== "archived" && record.worktreePath !== undefined)
    .map((record) => record.worktreePath as string);
  const result = await sweepSessionWorktrees({
    repoDir,
    rootDir: options.rootDir,
    livePaths,
  }).catch((error: unknown) => {
    console.error("[pi-phoenix] Worktree sweep failed:", error);
    return undefined;
  });
  if (result === undefined) return undefined;
  for (const path of result.removed) {
    manager.auditSession("worktree-swept", `Removed an orphaned worktree: ${path}`, { path });
  }
  for (const kept of result.kept) {
    manager.auditSession("worktree-orphan-kept", `Kept an orphaned worktree: ${kept.reason}`, {
      path: kept.path,
    });
  }
  if (result.removed.length > 0 || result.kept.length > 0) {
    console.log(
      `[pi-phoenix] Worktrees: ${String(result.removed.length)} removed, ${String(result.kept.length)} kept (uncommitted work).`,
    );
  }
  return result;
}
