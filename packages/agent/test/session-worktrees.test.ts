import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { AgentConfig } from "@pi-phoenix/core";
import { createPhoenixRuntime } from "../src/runtime.ts";

/**
 * The wiring, end to end (#158): `subagent_spawn({worktree: true})` gets a real checkout of its own,
 * the shell actually runs there, and `subagent_close` removes it.
 *
 * The helper has its own tests (`worktrees.test.ts`, real repositories, no mocks). These two are the
 * other half: that the option reaches the session row and the conversation's cwd, and that the
 * lifecycle cleans up after itself — the parts a unit test of `createSessionWorktree` cannot see.
 */

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

/** A tmp root with a workspace clone the runtime can branch from, and a config pointing at it. */
function makeWorkspace(): { root: string; config: AgentConfig; repo: string } {
  const root = mkdtempSync(join(tmpdir(), "phoenix-session-worktrees-"));
  const dataDir = join(root, "data");
  const liveDir = join(root, "slots", "blue");
  const stagingDir = join(root, "slots", "green");
  const workspaceDir = join(root, "workspace");
  const repo = join(workspaceDir, "pi-durable-phoenix");
  for (const dir of [dataDir, liveDir, stagingDir, join(repo, "packages", "core", "src")]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(repo, "README.md"), "clone\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "fixture@example.com");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "update-ref", "refs/remotes/origin/main", git(repo, "rev-parse", "HEAD"));
  return {
    root,
    repo,
    config: {
      telegramBotToken: "",
      allowedTelegramUserId: 12_345,
      provider: "faux",
      modelId: "faux-1",
      dataDir,
      liveDir,
      stagingDir,
      workspaceDir,
      slot: "blue",
      generation: 1,
      heartbeatIntervalMs: 500,
      headless: true,
    },
  };
}

function makeModels() {
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

describe("a subagent can run in its own worktree (#158)", () => {
  it(
    "runs the session shell inside the worktree and removes it on close",
    { timeout: 60_000 },
    async () => {
      const { root, repo, config } = makeWorkspace();
      try {
        const { faux, models } = makeModels();
        faux.setResponses([
          // The model asks the shell where it is: the only proof that matters is the cwd the tool ran in.
          fauxAssistantMessage(
            fauxToolCall("bash", { command: "pwd && git rev-parse --abbrev-ref HEAD" }),
          ),
          fauxAssistantMessage("Done"),
        ]);
        const runtime = await createPhoenixRuntime({
          config,
          models,
          onSwapRequested: () => undefined,
        });
        try {
          const spawned = await runtime.spawnSubagent({
            task: "Report the checkout you are in.",
            worktree: true,
          });
          const path = spawned.worktreePath;
          assert.ok(path, "the session row records its worktree");
          assert.equal(existsSync(path), true, "the worktree exists");

          const sessions = await runtime.sessions();
          const row = sessions.find((record) => record.key === spawned.key);
          assert.equal(row?.worktreePath, path, "and `phoenix_sessions` shows it");
          // `session/<dir>` is the branch contract: a session can push it like any feature branch.
          assert.equal(
            git(path, "rev-parse", "--abbrev-ref", "HEAD"),
            `session/${spawned.key.split("subagent-")[1]}`,
          );

          // The conversation's cwd is what the shell runs in — and it must survive the per-turn
          // `configure()` that `prepareConversation` performs (a worker conversation is stored with the
          // `owner` role, so an owner-only override would revert it to the staging slot).
          const conversation = await runtime.harness.conversation(
            spawned.conversationId,
            BACKGROUND_CONTEXT,
          );
          assert.ok(conversation);
          const agent = await conversation.agent(BACKGROUND_CONTEXT);
          assert.equal(
            agent.cwd,
            path,
            "the session runs in the worktree, not the shared checkout",
          );

          await waitFor(async () => {
            const current = (await runtime.sessions()).find((record) => record.key === spawned.key);
            return current !== undefined && current.state !== "running";
          });

          // A settled session with a clean tree has nothing left to keep, so the settle itself
          // reclaims it (`afterSettled` runs just after the row is written, hence the wait); close
          // then has nothing to remove and says so rather than claiming a removal.
          assert.equal(
            await waitFor(async () => !existsSync(path)),
            true,
            "the settle reclaimed the clean worktree",
          );
          const closed = await runtime.sessionTools.close(spawned.key, { reason: "done" });
          assert.equal(closed.ok, true);
          assert.equal(closed.worktree?.removed, false);
          assert.match(closed.worktree?.reason ?? "", /already gone/);
          assert.deepEqual(closed.worktree?.discarded, []);
          assert.equal(git(repo, "worktree", "list", "--porcelain").includes(path), false);
        } finally {
          await runtime.close();
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it(
    "keeps the shared checkout untouched and reports discarded work on close",
    { timeout: 60_000 },
    async () => {
      const { root, repo, config } = makeWorkspace();
      try {
        const { faux, models } = makeModels();
        faux.setResponses([
          fauxAssistantMessage(
            fauxToolCall("bash", { command: "echo half-done > unfinished.md" }),
            { stopReason: "toolUse" },
          ),
          fauxAssistantMessage("Left an edit uncommitted"),
          fauxAssistantMessage("Report received"),
        ]);
        const runtime = await createPhoenixRuntime({
          config,
          models,
          onSwapRequested: () => undefined,
        });
        try {
          const spawned = await runtime.spawnSubagent({
            task: "Leave work behind.",
            worktree: true,
          });
          const path = spawned.worktreePath;
          assert.ok(path);
          const settled = await waitFor(async () => {
            const current = (await runtime.sessions()).find((record) => record.key === spawned.key);
            return current !== undefined && current.state !== "running";
          });
          assert.equal(settled, true, "the run settles");
          assert.equal(existsSync(join(path, "unfinished.md")), true);

          // The point of the whole feature: the shared checkout's status is not touched by the session.
          assert.deepEqual(
            execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" }).trim(),
            "",
            "the session wrote in its own tree",
          );
          // A settle keeps a worktree with uncommitted work (audited, not discarded)…
          assert.equal(
            existsSync(path),
            true,
            "the settle must not delete a tree that still holds work",
          );

          // …and an explicit close says out loud what it threw away.
          const closed = await runtime.sessionTools.close(spawned.key, { reason: "abandoned" });
          assert.equal(closed.ok, true);
          assert.equal(closed.worktree?.removed, true);
          assert.deepEqual(closed.worktree?.discarded, ["unfinished.md"]);
          assert.equal(existsSync(path), false);
        } finally {
          await runtime.close();
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
