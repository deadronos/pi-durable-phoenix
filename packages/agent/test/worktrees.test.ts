import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  createSessionWorktree,
  discoverRepoDir,
  listSessionWorktrees,
  nextWorktreeDir,
  removeSessionWorktree,
  sweepSessionWorktrees,
  WORKTREE_GIT_IDENTITY,
  worktreeChanges,
} from "../src/worktrees.ts";

/**
 * These are real repositories, not mocks (#158) — the thing under test is git's own behaviour on a
 * worktree, and a mock of `git worktree add` would happily agree with a wrong design.
 */

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

/**
 * A repo shaped like this one: a workspace package with its own `node_modules` (a real dependency
 * plus a linked `@pi-phoenix/core`), and a `main` + `origin/main`.
 */
function makeRepo(): { root: string; repo: string; worktreesDir: string } {
  const root = mkdtempSync(join(tmpdir(), "phoenix-worktrees-"));
  const repo = join(root, "repo");
  mkdirSync(join(repo, "packages", "a", "node_modules", "dep"), { recursive: true });
  mkdirSync(join(repo, "packages", "a", "node_modules", "@pi-phoenix"), { recursive: true });
  mkdirSync(join(repo, "packages", "core", "src"), { recursive: true });
  mkdirSync(join(repo, "node_modules"), { recursive: true });
  writeFileSync(join(repo, "README.md"), "hello\n");
  writeFileSync(join(repo, "packages", "core", "src", "index.ts"), "export const core = 1;\n");
  writeFileSync(join(repo, "packages", "a", "node_modules", "dep", ".keep"), "");
  symlinkSync(
    join(repo, "packages", "core"),
    join(repo, "packages", "a", "node_modules", "@pi-phoenix", "core"),
    "dir",
  );
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "fixture@example.com");
  // The real repo's pattern is `node_modules/` (directories only), which does NOT match the root
  // symlink — the reason `createSessionWorktree` writes the worktree's own exclude file.
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  // A local `origin/main` so the default base ref is exercised, not just HEAD.
  git(repo, "update-ref", "refs/remotes/origin/main", git(repo, "rev-parse", "HEAD"));
  const worktreesDir = join(root, "workspace", "worktrees");
  mkdirSync(worktreesDir, { recursive: true });
  return { root, repo, worktreesDir };
}

describe("session worktrees (#158)", () => {
  it("creates a worktree on its own branch with working node_modules links", async () => {
    const { repo, worktreesDir } = makeRepo();
    const created = await createSessionWorktree({
      repoDir: repo,
      branch: "session/alpha",
      slug: "alpha",
      rootDir: worktreesDir,
    });

    assert.equal(created.path, join(worktreesDir, "alpha"));
    assert.equal(git(created.path, "rev-parse", "--abbrev-ref", "HEAD"), "session/alpha");
    // The default base ref is origin/main, not whatever the shared checkout has checked out.
    assert.equal(
      git(created.path, "rev-parse", "HEAD"),
      git(repo, "rev-parse", "refs/remotes/origin/main"),
    );

    const rootLink = join(created.path, "node_modules");
    assert.ok(existsSync(rootLink), "root node_modules is linked");
    assert.ok(lstatSync(rootLink).isSymbolicLink(), "root node_modules is a symlink, not a copy");
    assert.equal(readlinkSync(rootLink), join(repo, "node_modules"));

    // Package deps are materialised entry by entry (a directory symlink would resolve the workspace
    // packages to the shared checkout — see linkNodeModules).
    const packageLink = join(created.path, "packages", "a", "node_modules");
    assert.ok(lstatSync(packageLink).isDirectory(), "packages/a node_modules is a real directory");
    assert.ok(lstatSync(packageLink).isSymbolicLink() === false);
    assert.equal(
      readlinkSync(join(packageLink, "dep")),
      join(repo, "packages", "a", "node_modules", "dep"),
    );
    // A workspace package resolves to THIS worktree's copy, so a session types its own edits.
    assert.equal(
      readlinkSync(join(packageLink, "@pi-phoenix", "core")),
      join(created.path, "packages", "core"),
    );
    assert.equal(created.linked.includes(join("packages", "a", "node_modules")), true);
    assert.equal(created.linked.includes("node_modules"), true);
    // A fresh worktree is clean, so the removal guard measures the session's work and not our links.
    assert.deepEqual(await worktreeChanges(created.path), []);
  });

  it("commits inside the worktree without any global git identity", async () => {
    const { repo, worktreesDir } = makeRepo();
    const created = await createSessionWorktree({
      repoDir: repo,
      branch: "session/beta",
      slug: "beta",
      rootDir: worktreesDir,
    });

    // Local config, so no `-c user.name=…` and no global config is touched.
    assert.equal(git(created.path, "config", "--local", "user.name"), WORKTREE_GIT_IDENTITY.name);
    assert.equal(git(created.path, "config", "--local", "user.email"), WORKTREE_GIT_IDENTITY.email);

    writeFileSync(join(created.path, "note.md"), "work\n");
    git(created.path, "add", "note.md");
    const env = { ...process.env };
    delete env.GIT_AUTHOR_NAME;
    delete env.GIT_AUTHOR_EMAIL;
    delete env.GIT_COMMITTER_NAME;
    delete env.GIT_COMMITTER_EMAIL;
    execFileSync("git", ["-C", created.path, "commit", "-q", "-m", "work"], { env });
    assert.equal(git(created.path, "log", "-1", "--format=%an"), WORKTREE_GIT_IDENTITY.name);
    assert.match(git(created.path, "log", "-1", "--format=%s"), /work/);
  });

  it("runs two worktrees from one repo side by side, each on its own branch", async () => {
    const { repo, worktreesDir } = makeRepo();
    const first = await createSessionWorktree({
      repoDir: repo,
      branch: "session/one",
      slug: "one",
      rootDir: worktreesDir,
    });
    const second = await createSessionWorktree({
      repoDir: repo,
      branch: "session/two",
      slug: "two",
      rootDir: worktreesDir,
    });

    assert.notEqual(first.path, second.path);
    assert.equal(git(first.path, "rev-parse", "--abbrev-ref", "HEAD"), "session/one");
    assert.equal(git(second.path, "rev-parse", "--abbrev-ref", "HEAD"), "session/two");

    // Switching branches in one tree does not move the other: the collision this fixes.
    git(first.path, "checkout", "-q", "-b", "session/one-extra");
    assert.equal(git(second.path, "rev-parse", "--abbrev-ref", "HEAD"), "session/two");

    const listed = await listSessionWorktrees({ repoDir: repo, rootDir: worktreesDir });
    assert.deepEqual(
      listed.map((entry) => entry.path).toSorted(),
      [realpathSync(first.path), realpathSync(second.path)].toSorted(),
    );
  });

  it("makes the directory name unique when two sessions share a slug", async () => {
    const { repo, worktreesDir } = makeRepo();
    const first = await createSessionWorktree({
      repoDir: repo,
      branch: "session/same",
      slug: "same",
      rootDir: worktreesDir,
    });
    const second = await createSessionWorktree({
      repoDir: repo,
      branch: "session/same-2",
      slug: "same",
      rootDir: worktreesDir,
    });
    assert.equal(first.path, join(worktreesDir, "same"));
    assert.equal(second.path, join(worktreesDir, "same-2"));
    assert.equal(nextWorktreeDir(worktreesDir, "same"), join(worktreesDir, "same-3"));
  });

  it("removes a clean worktree and it disappears from git worktree list", async () => {
    const { repo, worktreesDir } = makeRepo();
    const created = await createSessionWorktree({
      repoDir: repo,
      branch: "session/gone",
      slug: "gone",
      rootDir: worktreesDir,
    });
    const createdRealPath = realpathSync(created.path);

    const removal = await removeSessionWorktree({ path: created.path });
    assert.equal(removal.removed, true);
    assert.deepEqual(removal.discarded, []);
    assert.equal(existsSync(created.path), false);
    assert.equal(git(repo, "worktree", "list", "--porcelain").includes(createdRealPath), false);
    assert.deepEqual(
      (await listSessionWorktrees({ repoDir: repo, rootDir: worktreesDir })).map((w) => w.path),
      [],
    );
  });

  it("refuses to discard uncommitted work unless forced, and says what a force discarded", async () => {
    const { repo, worktreesDir } = makeRepo();
    const created = await createSessionWorktree({
      repoDir: repo,
      branch: "session/dirty",
      slug: "dirty",
      rootDir: worktreesDir,
    });
    writeFileSync(join(created.path, "half-done.md"), "unfinished\n");

    const refused = await removeSessionWorktree({ path: created.path });
    assert.equal(refused.removed, false);
    assert.match(refused.reason ?? "", /uncommitted changes/);
    assert.match(refused.reason ?? "", /half-done\.md/);
    assert.equal(existsSync(created.path), true, "the work is still on disk");
    assert.deepEqual(await worktreeChanges(created.path), ["half-done.md"]);

    const forced = await removeSessionWorktree({ path: created.path, force: true });
    assert.equal(forced.removed, true);
    assert.deepEqual(forced.discarded, ["half-done.md"], "the caller can report what was lost");
    assert.equal(existsSync(created.path), false);
  });

  it("reports a missing directory as already gone instead of failing", async () => {
    const { worktreesDir } = makeRepo();
    const result = await removeSessionWorktree({ path: join(worktreesDir, "never-existed") });
    assert.equal(result.removed, false);
    assert.match(result.reason ?? "", /already gone/);
  });

  it("sweeps an orphaned worktree, leaves a live one alone and keeps a dirty orphan", async () => {
    const { repo, worktreesDir } = makeRepo();
    const live = await createSessionWorktree({
      repoDir: repo,
      branch: "session/live",
      slug: "live",
      rootDir: worktreesDir,
    });
    const orphan = await createSessionWorktree({
      repoDir: repo,
      branch: "session/orphan",
      slug: "orphan",
      rootDir: worktreesDir,
    });
    const dirtyOrphan = await createSessionWorktree({
      repoDir: repo,
      branch: "session/dirty-orphan",
      slug: "dirty-orphan",
      rootDir: worktreesDir,
    });
    const orphanRealPath = realpathSync(orphan.path);
    const dirtyOrphanRealPath = realpathSync(dirtyOrphan.path);
    writeFileSync(join(dirtyOrphan.path, "unpushed.md"), "work that never made it out\n");

    const swept = await sweepSessionWorktrees({
      repoDir: repo,
      rootDir: worktreesDir,
      livePaths: [live.path],
    });

    assert.equal(existsSync(live.path), true, "a live session's worktree is untouched");
    assert.equal(existsSync(orphan.path), false, "the orphan is reclaimed");
    assert.deepEqual(swept.removed, [orphanRealPath]);
    assert.equal(existsSync(dirtyOrphan.path), true, "work is never discarded by the sweep");
    assert.equal(swept.kept.length, 1);
    assert.equal(swept.kept[0]?.path, dirtyOrphanRealPath);
    assert.match(swept.kept[0]?.reason ?? "", /unpushed\.md/);

    // Forcing is possible but explicit: only a caller that has decided to lose the work gets it.
    const forced = await sweepSessionWorktrees({
      repoDir: repo,
      rootDir: worktreesDir,
      livePaths: [live.path],
      force: true,
    });
    assert.deepEqual(forced.removed, [dirtyOrphanRealPath]);
    assert.equal(existsSync(dirtyOrphan.path), false);
  });

  it("fails actionably when the branch is already checked out elsewhere", async () => {
    const { repo, worktreesDir } = makeRepo();
    await createSessionWorktree({
      repoDir: repo,
      branch: "session/taken",
      slug: "taken",
      rootDir: worktreesDir,
    });

    await assert.rejects(
      createSessionWorktree({
        repoDir: repo,
        branch: "session/taken",
        slug: "taken-2",
        rootDir: worktreesDir,
      }),
      (error: Error) => {
        assert.match(error.message, /already checked out/i);
        // Actionable: it names the way out, not just the failure.
        assert.match(error.message, /Pick another branch name|git worktree list/);
        return true;
      },
    );
    // The failed attempt left nothing behind.
    assert.equal(existsSync(join(worktreesDir, "taken-2")), false);
  });

  it("fails actionably when the repo directory is not a checkout", async () => {
    const { root, worktreesDir } = makeRepo();
    const notARepo = join(root, "not-a-repo");
    mkdirSync(notARepo);
    await assert.rejects(
      createSessionWorktree({
        repoDir: notARepo,
        branch: "session/nope",
        slug: "nope",
        rootDir: worktreesDir,
      }),
      /is not a git checkout/,
    );
    await assert.rejects(
      createSessionWorktree({
        repoDir: join(root, "missing"),
        branch: "session/nope",
        slug: "nope",
        rootDir: worktreesDir,
      }),
      /does not exist/,
    );
  });

  it("discovers the clone under the workspace, not the workspace itself", () => {
    const { root, repo } = makeRepo();
    assert.equal(discoverRepoDir(join(root, "workspace")), undefined);
    const workspace = join(root, "workspace");
    git(join(root, "repo"), "init", "-q", join(workspace, "pi-durable-phoenix"));
    assert.equal(discoverRepoDir(workspace), join(workspace, "pi-durable-phoenix"));
    assert.equal(discoverRepoDir(undefined), undefined);
    // A workspace that is itself a repo is accepted too.
    assert.equal(discoverRepoDir(repo), repo);
  });
});
