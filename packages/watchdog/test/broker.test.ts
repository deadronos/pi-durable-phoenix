import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  type BrokerCommandRunner,
  type BrokerRebuildRequest,
  processPendingRebuild,
} from "../../../deploy/host-deploy-broker.ts";

function writeRequest(dir: string, changes: Partial<BrokerRebuildRequest> = {}) {
  const request = {
    id: "request-1",
    ref: "main",
    reason: "Update Watchdog",
    resyncSlots: true,
    approvedByOwner: true,
    requestedAt: Date.now(),
    ...changes,
  };
  const raw = JSON.stringify(request);
  writeFileSync(join(dir, "rebuild-request.json"), raw);
  return { id: request.id, digest: createHash("sha256").update(raw).digest("hex") };
}

describe("Host Deploy Broker", () => {
  it("leaves requests pending until the host approves the exact ID and content", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-authorization-"));
    try {
      const first = writeRequest(dir);
      const runner: BrokerCommandRunner = {
        exec: () => assert.fail("Unapproved request invoked a host command"),
        checkHealth: async () => assert.fail("Unapproved request invoked a health check"),
      };
      const options = { repoRoot: dir, brokerDir: dir, runner };
      assert.equal(await processPendingRebuild(options), null);
      assert.equal(
        await processPendingRebuild({ ...options, approval: { ...first, id: "other-id" } }),
        null,
      );
      writeRequest(dir, { resyncSlots: false });
      assert.equal(await processPendingRebuild({ ...options, approval: first }), null);
      assert.ok(existsSync(join(dir, "rebuild-request.json")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects stale, disallowed-ref, and dirty-tree requests after host approval", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-reject-"));
    try {
      const runner: BrokerCommandRunner = {
        exec: (command, args) => {
          assert.deepEqual([command, ...args], ["git", "status", "--porcelain"]);
          return " M Dockerfile";
        },
        checkHealth: async () => assert.fail("Rejected request invoked a health check"),
      };
      for (const [changes, reason] of [
        [{ requestedAt: 1 }, /stale/],
        [{ ref: "other-branch" }, /not in allowed refs/],
        [{}, /uncommitted changes/],
      ] as const) {
        const approval = writeRequest(dir, changes);
        const result = await processPendingRebuild({
          repoRoot: dir,
          brokerDir: dir,
          runner,
          approval,
        });
        assert.equal(result?.status, "rejected");
        assert.match(result.summary, reason);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks the candidate generation and verifies the previous slot after rollback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-exec-"));
    try {
      const commands: string[] = [];
      const targets: unknown[] = [];
      let candidateHealthy = true;
      let restoredHealthy = true;
      const runner: BrokerCommandRunner = {
        exec(cmd, args) {
          commands.push(`${cmd} ${args.join(" ")}`);
          if (cmd === "git" && args[0] === "rev-parse") return "a".repeat(40);
          if (cmd === "docker" && args[0] === "inspect") {
            return args[2] === "{{.Image}}" ? "sha256:previous" : "phoenix";
          }
          if (args.includes("--stage-candidate")) {
            return 'install log\nPHOENIX_SLOT_RESULT={"slot":"green","previous":"blue"}';
          }
          if (args.includes("--activate-slot")) {
            return 'PHOENIX_SLOT_RESULT={"slot":"green","generation":2}';
          }
          if (args.includes("--restore-slot")) {
            return 'PHOENIX_SLOT_RESULT={"slot":"blue","generation":3}';
          }
          return "";
        },
        async checkHealth(_container, _cwd, _timeout, target) {
          targets.push(target);
          return target?.slot === "blue" ? restoredHealthy : candidateHealthy;
        },
      };
      const options = { repoRoot: dir, brokerDir: dir, cooldownMs: 0, runner };
      const success = await processPendingRebuild({ ...options, approval: writeRequest(dir) });
      assert.equal(success?.status, "succeeded");
      assert.deepEqual(targets, [{ slot: "green", generation: 2 }]);
      assert.ok(
        commands.indexOf("docker compose stop phoenix") <
          commands.findIndex((c) => c.includes("--stage-candidate")),
      );
      assert.ok(commands.some((c) => c.includes("--activate-slot green")));
      assert.equal(
        commands.some((c) => c.includes("bootstrap.ts --force")),
        false,
      );

      candidateHealthy = false;
      targets.length = 0;
      commands.length = 0;
      const rollback = await processPendingRebuild({
        ...options,
        approval: writeRequest(dir, { id: "rollback" }),
      });
      assert.equal(rollback?.status, "rolled_back");
      assert.deepEqual(targets, [
        { slot: "green", generation: 2 },
        { slot: "blue", generation: 3 },
      ]);
      const restore = commands.findIndex((c) => c.includes("--restore-slot blue"));
      assert.ok(restore >= 0);
      assert.ok(restore < commands.indexOf("docker tag sha256:previous phoenix"));

      restoredHealthy = false;
      const failed = await processPendingRebuild({
        ...options,
        approval: writeRequest(dir, { id: "rollback-failed" }),
      });
      assert.equal(failed?.status, "failed");
      assert.match(failed.summary, /previous agent did not become ready/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
