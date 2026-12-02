import { execFile } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/**
 * A git worktree per subagent session (#158).
 *
 * Why this exists: the staging write lease serialises *writes*, but repo-writing sessions still
 * shared one checkout, so they collided on branch switches and test runs — a reviewer pushed into
 * a fixer's tree, a continuation ran beside its own original, and the owner switched a branch under
 * a live session. A worktree makes the checkout itself per-session, which is the actual resource
 * that was shared.
 *
 * The trick that makes it cheap: `node_modules` is not copied or installed, it is symlinked from
 * the source checkout (root and every `packages/*`). That is enough for `tsc`, `oxlint` and
 * `node --test` to run in the worktree, with no install, no network and none of the
 * `ERR_PNPM_IGNORED_BUILDS` trouble a fresh install has here (#56).
 *
 * Known limitation, deliberately accepted: the symlink is *shared*, so a worktree that changes a
 * dependency sees every other worktree's `node_modules` too. A per-worktree `pnpm install` would
 * cost network and disk per session; that trade is written down in the PR, not hidden.
 */

/** Commit identity written into each worktree's local config, so `git commit` works there. */
export const WORKTREE_GIT_IDENTITY = {
  name: "pi-phoenix",
  email: "pi-phoenix@users.noreply.github.com",
} as const;

/** Directory name of the shared clone inside the workspace (same convention as deploy-report). */
const CLONE_DIR_NAME = "pi-durable-phoenix";

export interface CreateWorktreeInput {
  /** The checkout to branch from — any worktree of the repository will do. */
  repoDir: string;
  /** New branch created for this worktree (must not be checked out anywhere else). */
  branch: string;
  /**
   * What the new branch starts from. Defaults to `origin/main`, then `main`, then `HEAD` — a
   * session should start from what is *pushed*, not from whatever the shared checkout happens to
   * have checked out when it is spawned. Pass an explicit ref to branch off a PR branch.
   */
  baseRef?: string;
  /** Directory name below `rootDir` (the session slug). Made unique on disk by the caller. */
  slug: string;
  /** Parent directory for session worktrees, normally `<workspaceDir>/worktrees`. */
  rootDir: string;
}

export interface CreatedWorktree {
  /** Absolute path of the new worktree. */
  path: string;
  branch: string;
  /** Worktree-relative paths of the `node_modules` symlinks that were created. */
  linked: string[];
}

export interface RemoveWorktreeResult {
  removed: boolean;
  /**
   * Paths whose uncommitted changes were discarded. Only ever populated when the removal was forced
   * — losing a session's work silently is worse than the collision this feature fixes.
   */
  discarded: string[];
  /** Why the worktree was kept (or why nothing was there to remove). */
  reason?: string;
}

export interface ListedWorktree {
  path: string;
  branch: string | null;
}

function isGitRepo(dir: string): boolean {
  return existsSync(join(dir, ".git"));
}

/**
 * Where the shared clone is, when a caller did not pass one.
 *
 * `PHOENIX_WORKSPACE_DIR` is the *parent* of the clone (`.../workspace/pi-durable-phoenix`), so the
 * clone is probed explicitly before falling back to the workspace itself being a repo. No directory
 * scan: picking "the first git repo in the workspace" would eventually branch from the wrong one.
 */
export function discoverRepoDir(workspaceDir: string | undefined): string | undefined {
  if (workspaceDir === undefined) return undefined;
  const nested = join(workspaceDir, CLONE_DIR_NAME);
  if (isGitRepo(nested)) return nested;
  if (isGitRepo(workspaceDir)) return workspaceDir;
  return undefined;
}

/** `git` in `cwd`, output trimmed; failures become one actionable sentence, not a stderr dump. */
async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await exec("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout.trim();
  } catch (error) {
    throw new Error(describeGitFailure(args, cwd, error), { cause: error });
  }
}

function describeGitFailure(args: readonly string[], cwd: string, error: unknown): string {
  const stderr =
    typeof error === "object" && error !== null && "stderr" in error
      ? String((error as { stderr?: unknown }).stderr ?? "")
      : "";
  const detail =
    stderr.trim() === "" ? (error instanceof Error ? error.message : String(error)) : stderr.trim();
  const message = `git ${args.join(" ")} failed in ${cwd}: ${detail}`;
  if (/is already checked out at/i.test(detail)) {
    return `${message}\nThat branch is live in another checkout. Pick another branch name, or close that session first (git worktree list shows where it is).`;
  }
  if (/not a git repository/i.test(detail)) {
    return `${message}\nThe repo directory does not look like a git checkout; pass the clone's path.`;
  }
  if (/already exists/i.test(detail)) {
    return `${message}\nThe worktree directory already exists; remove it or pick another slug.`;
  }
  return message;
}

async function refExists(repoDir: string, ref: string): Promise<boolean> {
  try {
    await exec("git", ["-C", repoDir, "rev-parse", "--verify", "--quiet", ref], {
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return true;
  } catch {
    return false;
  }
}

/** `origin/main`, else `main`, else `HEAD` — see `CreateWorktreeInput.baseRef`. */
async function defaultBaseRef(repoDir: string): Promise<string> {
  for (const candidate of ["origin/main", "main"]) {
    if (await refExists(repoDir, `${candidate}^{commit}`)) return candidate;
  }
  return "HEAD";
}

/**
 * Give the worktree working dependencies without installing anything.
 *
 * Two different shapes, for two reasons learned the hard way:
 *
 * - **Root `node_modules`** is one symlink to the source checkout. It is deliberately *not* a real
 *   directory: with a real one, `pnpm -r` treats the worktree as an installed project, runs a
 *   `verify-deps-before-run` install, writes into the shared pnpm store and **rewires the source
 *   checkout's `@pi-phoenix/*` links to the worktree**. As a symlink, pnpm refuses loudly with
 *   `ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH` instead of corrupting anything. `tsc`, `oxlint` and
 *   `node --test` work fine through it.
 * - **Each `packages/<pkg>/node_modules`** is a real directory whose entries are symlinked, because
 *   a single directory symlink would resolve `@pi-phoenix/core` to the *shared* checkout's core: a
 *   session editing `packages/core` in its worktree would then typecheck stale sources. Workspace
 *   packages therefore point at the worktree's own packages; everything else points at the source.
 *
 * Absent package dirs are skipped silently; an existing target is left alone, so this is idempotent.
 */
export function linkNodeModules(repoDir: string, worktreePath: string): string[] {
  const linked: string[] = [];

  const rootTarget = join(worktreePath, "node_modules");
  const rootSource = join(repoDir, "node_modules");
  if (existsSync(rootSource) && !lstatExists(rootTarget)) {
    symlinkSync(rootSource, rootTarget, "dir");
    linked.push("node_modules");
  }

  const packagesDir = join(repoDir, "packages");
  if (!existsSync(packagesDir)) return linked;
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const relative = join("packages", entry.name, "node_modules");
    const source = join(repoDir, relative);
    const target = join(worktreePath, relative);
    if (!existsSync(source) || lstatExists(target)) continue;
    // The package directory itself may not exist in the worktree: a package whose only contents are
    // ignored (a nested `node_modules`) has no tracked files for git to materialise.
    mkdirSync(target, { recursive: true });
    for (const child of readdirSync(source, { withFileTypes: true })) {
      const childTarget = join(target, child.name);
      if (child.name === "@pi-phoenix") {
        mkdirSync(childTarget, { recursive: true });
        for (const workspaceEntry of readdirSync(join(source, child.name))) {
          const local = join(worktreePath, "packages", workspaceEntry);
          const shared = join(source, child.name, workspaceEntry);
          symlinkSync(existsSync(local) ? local : shared, join(childTarget, workspaceEntry), "dir");
        }
        continue;
      }
      if (lstatExists(childTarget)) continue;
      symlinkSync(join(source, child.name), childTarget, "dir");
    }
    linked.push(relative);
  }
  return linked;
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Keep the root `node_modules` symlink out of `git status` (see `createSessionWorktree`). */
async function excludeRootLinks(worktreePath: string): Promise<void> {
  const excludePath = await git(worktreePath, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "info/exclude",
  ]);
  mkdirSync(dirname(excludePath), { recursive: true });
  const current = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
  if (current.split("\n").some((line) => line.trim() === "/node_modules")) return;
  const separator = current === "" || current.endsWith("\n") ? "" : "\n";
  writeFileSync(excludePath, `${current}${separator}/node_modules\n`);
}

/** First free `<rootDir>/<slug>`, `<rootDir>/<slug>-2`, … — two sessions may share a slug. */
export function nextWorktreeDir(rootDir: string, slug: string): string {
  const base = join(rootDir, slug);
  if (!lstatExists(base)) return base;
  for (let seq = 2; seq < 1_000; seq += 1) {
    const candidate = `${base}-${String(seq)}`;
    if (!lstatExists(candidate)) return candidate;
  }
  return `${base}-${String(Date.now())}`;
}

/**
 * Create a worktree on a fresh branch, with working `node_modules` and a local commit identity.
 *
 * Fails loudly (and actionably) when the repo is missing, the branch is already checked out, or the
 * directory already exists — a silently half-created worktree would be worse than no worktree.
 */
export async function createSessionWorktree(input: CreateWorktreeInput): Promise<CreatedWorktree> {
  if (!existsSync(input.repoDir)) {
    throw new Error(`Cannot create a worktree: repo directory ${input.repoDir} does not exist.`);
  }
  if (!isGitRepo(input.repoDir)) {
    throw new Error(
      `Cannot create a worktree: ${input.repoDir} is not a git checkout (no .git). Point the session at the clone.`,
    );
  }
  const path = nextWorktreeDir(resolve(input.rootDir), input.slug);
  const checkedOut = (await listAllWorktrees(input.repoDir)).find(
    (entry) => entry.branch === input.branch,
  );
  if (checkedOut !== undefined) {
    throw new Error(
      `Cannot create a worktree on branch "${input.branch}": it is already checked out at ${checkedOut.path}. Pick another branch name, or close the session that owns it (git worktree list shows them all).`,
    );
  }
  if (await refExists(input.repoDir, `refs/heads/${input.branch}^{commit}`)) {
    throw new Error(
      `Cannot create a worktree on branch "${input.branch}": a branch with that name already exists in ${input.repoDir} and is not checked out. Pick another branch name, or delete it with git branch -D.`,
    );
  }
  const baseRef = input.baseRef ?? (await defaultBaseRef(input.repoDir));
  await git(input.repoDir, ["worktree", "add", "-b", input.branch, path, baseRef]);

  const linked = linkNodeModules(input.repoDir, path);
  // `.gitignore` says `node_modules/` — a directory pattern, which does not match the *symlink* we
  // just created at the root, so git reported it as untracked and every worktree looked dirty to the
  // removal safety check. The worktree's own exclude file fixes that without touching the repository.
  await excludeRootLinks(path);
  // Local, so a commit needs no `-c user.name=…` and the shared/global config is untouched: a
  // session that forgets the flag used to lose its commit at `git commit` (#158).
  await git(path, ["config", "user.name", WORKTREE_GIT_IDENTITY.name]);
  await git(path, ["config", "user.email", WORKTREE_GIT_IDENTITY.email]);
  return { path, branch: input.branch, linked };
}

/** The repository a worktree belongs to, from git's own common dir — no guessing from the path. */
export async function worktreeRepoRoot(worktreePath: string): Promise<string> {
  const commonDir = await git(worktreePath, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  // `<repo>/.git` → `<repo>`; a bare repo keeps the common dir itself, so fall back to it.
  return basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
}

/** Uncommitted changes (tracked or untracked, ignoring ignored files such as the node_modules links). */
export async function worktreeChanges(worktreePath: string): Promise<string[]> {
  const porcelain = await git(worktreePath, ["status", "--porcelain"]);
  return porcelain === ""
    ? []
    : porcelain
        .split("\n")
        .map((line) => line.slice(3).trim())
        .filter((line) => line !== "");
}

/**
 * Remove a session worktree.
 *
 * Refuses when the tree has uncommitted changes and `force` is not set: a session that is closed by
 * accident keeps its work on disk. A forced removal reports what it discarded so the caller can say
 * so out loud, which is the difference between losing work loudly and losing it silently.
 */
export async function removeSessionWorktree(input: {
  path: string;
  /** Repository to run `git worktree remove` from; derived from the worktree when absent. */
  repoDir?: string;
  force?: boolean;
}): Promise<RemoveWorktreeResult> {
  if (!lstatExists(input.path)) {
    return { removed: false, discarded: [], reason: "the worktree is already gone" };
  }
  let changes: string[];
  try {
    changes = await worktreeChanges(input.path);
  } catch (error) {
    return {
      removed: false,
      discarded: [],
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const force = input.force === true;
  if (changes.length > 0 && !force) {
    return {
      removed: false,
      discarded: [],
      reason: `uncommitted changes in ${String(changes.length)} path(s): ${changes.slice(0, 5).join(", ")}${changes.length > 5 ? ", …" : ""}. Commit, push, or close with force to discard them.`,
    };
  }
  const repoDir = input.repoDir ?? (await worktreeRepoRoot(input.path));
  try {
    await git(repoDir, ["worktree", "remove", "--force", input.path]);
  } catch (error) {
    // A worktree git no longer tracks (or one whose metadata was lost) still occupies disk; the
    // directory is ours by construction (`rootDir/<slug>`), so fall back to deleting it and pruning.
    if (!force) throw error;
    rmSync(input.path, { recursive: true, force: true });
    await git(repoDir, ["worktree", "prune"]).catch(() => "");
  }
  await git(repoDir, ["worktree", "prune"]).catch(() => "");
  return { removed: true, discarded: changes };
}

/** Every worktree of `repoDir`, wherever it lives. */
export async function listAllWorktrees(repoDir: string): Promise<ListedWorktree[]> {
  const out = await git(repoDir, ["worktree", "list", "--porcelain"]);
  const listed: ListedWorktree[] = [];
  let current: { path: string; branch: string | null } | undefined;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current !== undefined) listed.push(current);
      current = { path: line.slice("worktree ".length).trim(), branch: null };
      continue;
    }
    if (current !== undefined && line.startsWith("branch ")) {
      current.branch = line
        .slice("branch ".length)
        .replace(/^refs\/heads\//, "")
        .trim();
    }
  }
  if (current !== undefined) listed.push(current);
  return listed;
}

/** Every worktree of `repoDir` that lives under `rootDir` — the session worktrees, and nothing else. */
export async function listSessionWorktrees(input: {
  repoDir: string;
  rootDir: string;
}): Promise<ListedWorktree[]> {
  const root = canonical(input.rootDir);
  return (await listAllWorktrees(input.repoDir)).filter(
    (entry) => canonical(dirname(entry.path)) === root,
  );
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export interface WorktreeSweepResult {
  removed: string[];
  kept: { path: string; reason: string }[];
  /** Worktrees found under `rootDir`, whether or not this pass touched them. */
  seen: string[];
}

/**
 * Boot sweep for orphaned worktrees (#158).
 *
 * A worktree whose session row is gone (or archived) is dead weight — exactly how a workspace fills
 * up without anyone noticing. Live sessions are left completely alone. An orphan with uncommitted
 * work is **reported, not deleted**: the owner can decide, and the report names the paths, because
 * silently discarding a dead session's branch is the one outcome worse than a stale directory.
 */
export async function sweepSessionWorktrees(input: {
  repoDir: string;
  rootDir: string;
  /** Worktree paths that belong to a live session. */
  livePaths: readonly string[];
  force?: boolean;
}): Promise<WorktreeSweepResult> {
  if (!existsSync(input.rootDir)) return { removed: [], kept: [], seen: [] };
  const live = new Set(input.livePaths.map(canonical));
  const listed = await listSessionWorktrees(input);
  const result: WorktreeSweepResult = { removed: [], kept: [], seen: listed.map((w) => w.path) };
  for (const entry of listed) {
    if (live.has(canonical(entry.path))) continue;
    const removal = await removeSessionWorktree({
      path: entry.path,
      repoDir: input.repoDir,
      ...(input.force === true ? { force: true } : {}),
    });
    if (removal.removed) result.removed.push(entry.path);
    else result.kept.push({ path: entry.path, reason: removal.reason ?? "could not be removed" });
  }
  return result;
}
