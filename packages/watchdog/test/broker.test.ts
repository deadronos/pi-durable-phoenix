import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  acquireDeployLock,
  writeJsonAtomic,
  type BrokerCommandRunner,
  type BrokerRebuildRequest,
  composeFilesFromEnv,
  MAX_REQUEST_BYTES,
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
  it("loads extracted sibling modules through the normal host entry point", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-entry-"));
    try {
      const brokerPath = fileURLToPath(
        new URL("../../../deploy/host-deploy-broker.ts", import.meta.url),
      );
      const output = execFileSync(process.execPath, [brokerPath, "--once"], {
        encoding: "utf8",
        env: { ...process.env, PHOENIX_BROKER_DIR: dir },
      });
      assert.equal(output, "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cleans up its temp file when an atomic JSON rename fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-atomic-"));
    try {
      const target = join(dir, "state.json");
      mkdirSync(target);
      assert.throws(() => writeJsonAtomic(target, { state: "new" }));
      assert.deepEqual(
        readdirSync(dir).filter((name) => name.endsWith(".tmp")),
        [],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves requests pending until the host approves the exact ID and content", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-authorization-"));
    try {
      const first = writeRequest(dir);
      const runner: BrokerCommandRunner = {
        exec: () => assert.fail("Unapproved request invoked a host command"),
        checkHealth: async () => assert.fail("Unapproved request invoked a health check"),
      };
      const options = { repoRoot: dir, brokerDir: dir, hostStateDir: dir, runner };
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
          hostStateDir: dir,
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
      const options = { repoRoot: dir, brokerDir: dir, hostStateDir: dir, cooldownMs: 0, runner };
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

describe("Host Deploy Broker compose overlays (#110)", () => {
  it("parses COMPOSE_FILE the way compose does", () => {
    assert.deepEqual(composeFilesFromEnv({}), []);
    assert.deepEqual(composeFilesFromEnv({ COMPOSE_FILE: "docker-compose.yml" }), [
      "docker-compose.yml",
    ]);
    assert.deepEqual(
      composeFilesFromEnv({
        COMPOSE_FILE: "docker-compose.yml:docker-compose.tailscale.yml",
      }),
      ["docker-compose.yml", "docker-compose.tailscale.yml"],
    );
    assert.deepEqual(
      composeFilesFromEnv({ COMPOSE_FILE: "a.yml;b.yml", COMPOSE_PATH_SEPARATOR: ";" }),
      ["a.yml", "b.yml"],
    );
  });

  it("forwards every configured compose file to every docker compose command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-compose-"));
    try {
      const composeCalls: string[][] = [];
      const runner: BrokerCommandRunner = {
        exec(cmd, args) {
          if (cmd === "git" && args[0] === "rev-parse") return "a".repeat(40);
          if (cmd === "docker" && args[0] === "inspect") return "sha256:previous";
          if (cmd === "docker" && args[0] === "compose") {
            composeCalls.push(args);
            if (args.includes("--stage-candidate")) {
              return 'PHOENIX_SLOT_RESULT={"slot":"green","previous":"blue"}';
            }
            if (args.includes("--activate-slot")) {
              return 'PHOENIX_SLOT_RESULT={"slot":"green","generation":2}';
            }
          }
          return "";
        },
        checkHealth: async () => true,
      };
      const overlays = ["docker-compose.yml", "docker-compose.tailscale.yml"];
      const result = await processPendingRebuild({
        repoRoot: dir,
        brokerDir: dir,
        hostStateDir: dir,
        cooldownMs: 0,
        runner,
        composeFiles: overlays,
        approval: writeRequest(dir),
      });
      assert.equal(result?.status, "succeeded");
      assert.ok(
        composeCalls.length >= 4,
        `expected compose calls, got ${String(composeCalls.length)}`,
      );
      for (const call of composeCalls) {
        assert.deepEqual(call.slice(1, 5), ["-f", overlays[0], "-f", overlays[1]]);
      }
      // The overlay must not be dropped from the recreate step, which is what publishes ports.
      assert.ok(
        composeCalls.some(
          (call) => call.includes("up") && call.includes("--force-recreate") && call.includes("-d"),
        ),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Host Deploy Broker deploy lock (#110)", () => {
  it("records the owner PID and refuses a second live deploy", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-lock-"));
    try {
      const lockPath = join(dir, "deploy-active");
      const lock = acquireDeployLock(lockPath, { pid: 4_242, isAlive: () => true });
      assert.equal(lock.recoveredStaleOwner, null);
      assert.ok(statSync(join(lockPath, "owner.json")).isFile());
      assert.throws(
        () => acquireDeployLock(lockPath, { pid: 4_243, isAlive: () => true }),
        /Another deploy \(pid 4242/,
      );
      lock.release();
      assert.equal(existsSync(lockPath), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers a lock whose owner PID is gone", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-stale-"));
    try {
      const lockPath = join(dir, "deploy-active");
      acquireDeployLock(lockPath, { pid: 9_999, isAlive: () => true });
      const recovered = acquireDeployLock(lockPath, { pid: 1_234, isAlive: () => false });
      assert.equal(recovered.recoveredStaleOwner?.pid, 9_999);
      recovered.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats a lock with no owner file as held during the grace window only", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-noowner-"));
    try {
      const lockPath = join(dir, "deploy-active");
      mkdirSync(lockPath);
      assert.throws(
        () => acquireDeployLock(lockPath, { graceMs: 10_000, retryBudgetMs: 50, retryDelayMs: 5 }),
        /owner file is not written yet/,
      );
      // Past the grace window the missing owner file is treated as a crash between mkdir and write.
      const recovered = acquireDeployLock(lockPath, {
        now: () => Date.now() + 60_000,
        graceMs: 1_000,
      });
      assert.equal(recovered.recoveredStaleOwner, null);
      recovered.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never removes a lock that was recovered from this process", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-steal-"));
    try {
      const lockPath = join(dir, "deploy-active");
      const lock = acquireDeployLock(lockPath, { pid: 4_242, isAlive: () => true });
      // Another process recovered the lock from us (we were presumed dead).
      writeFileSync(join(lockPath, "owner.json"), `${JSON.stringify({ pid: 5_555 })}\n`);
      lock.release();
      assert.ok(existsSync(lockPath), "release() must not delete someone else's lock");
      assert.match(readFileSync(join(lockPath, "owner.json"), "utf8"), /5555/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries instead of stealing while another process is recovering the lock", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-mutex-"));
    try {
      const lockPath = join(dir, "deploy-active");
      // Stale lock plus a *live* recovery mutex: the contender must wait, not remove anything.
      mkdirSync(lockPath);
      writeFileSync(join(lockPath, "owner.json"), `${JSON.stringify({ pid: 9_999 })}\n`);
      mkdirSync(`${lockPath}.recovery`);
      writeFileSync(
        join(`${lockPath}.recovery`, "owner.json"),
        `${JSON.stringify({ pid: 5_555 })}\n`,
      );
      assert.throws(
        () =>
          acquireDeployLock(lockPath, {
            isAlive: (pid) => pid === 5_555,
            retryBudgetMs: 60,
            retryDelayMs: 5,
          }),
        /another deploy is recovering it/,
      );
      assert.ok(existsSync(lockPath), "the stale lock must be left alone");
      assert.match(readFileSync(join(lockPath, "owner.json"), "utf8"), /9999/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("puts back a live lock it quarantined, instead of deleting it", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-restore-"));
    try {
      const lockPath = join(dir, "deploy-active");
      mkdirSync(lockPath);
      writeFileSync(join(lockPath, "owner.json"), `${JSON.stringify({ pid: 5_555 })}\n`);
      // Stale on the first two probes, alive on the third: the first decision says "steal", the
      // post-rename inspection says "that was a live lock after all".
      let probes = 0;
      const isAlive = () => {
        probes += 1;
        return probes >= 3;
      };
      assert.throws(
        () =>
          acquireDeployLock(lockPath, { pid: 4_242, isAlive, retryBudgetMs: 60, retryDelayMs: 5 }),
        /Another deploy \(pid 5555/,
      );
      assert.ok(existsSync(lockPath), "the displaced live lock must be restored");
      assert.match(readFileSync(join(lockPath, "owner.json"), "utf8"), /5555/);
      assert.deepEqual(
        readdirSync(dir).filter((name) => name.includes(".stolen-")),
        [],
        "quarantine directories must not be left behind",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes its own lock back instead of denying itself", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-own-"));
    try {
      const lockPath = join(dir, "deploy-active");
      mkdirSync(lockPath);
      writeFileSync(join(lockPath, "owner.json"), `${JSON.stringify({ pid: 4_242 })}\n`);
      const lock = acquireDeployLock(lockPath, { pid: 4_242, isAlive: () => true });
      assert.equal(lock.recoveredStaleOwner, null);
      lock.release();
      assert.equal(existsSync(lockPath), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers a recovery mutex left behind by a dead process", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-deadmutex-"));
    try {
      const lockPath = join(dir, "deploy-active");
      mkdirSync(lockPath);
      writeFileSync(join(lockPath, "owner.json"), `${JSON.stringify({ pid: 4_194_304 })}\n`);
      mkdirSync(`${lockPath}.recovery`);
      writeFileSync(
        join(`${lockPath}.recovery`, "owner.json"),
        `${JSON.stringify({ pid: 4_194_304 })}\n`,
      );
      const lock = acquireDeployLock(lockPath, { pid: 777 });
      assert.equal(lock.recoveredStaleOwner?.pid, 4_194_304);
      assert.equal(existsSync(`${lockPath}.recovery`), false);
      lock.release();
      assert.equal(existsSync(lockPath), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects a dead PID through the default liveness probe", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-deadpid-"));
    try {
      const lockPath = join(dir, "deploy-active");
      mkdirSync(lockPath);
      // PID 2^22 is outside the default pid_max and cannot be alive.
      writeFileSync(join(lockPath, "owner.json"), JSON.stringify({ pid: 4_194_304 }));
      const recovered = acquireDeployLock(lockPath);
      assert.equal(recovered.recoveredStaleOwner?.pid, 4_194_304);
      recovered.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Host Deploy Broker request bounds (#110)", () => {
  it("rejects an oversized request instead of parsing it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-oversize-"));
    try {
      const raw = JSON.stringify({
        id: "huge",
        ref: "main",
        reason: "x".repeat(MAX_REQUEST_BYTES),
        resyncSlots: true,
        approvedByOwner: true,
        requestedAt: Date.now(),
      });
      writeFileSync(join(dir, "rebuild-request.json"), raw);
      const digest = createHash("sha256").update(raw).digest("hex");
      const runner: BrokerCommandRunner = {
        exec: () => assert.fail("Oversized request invoked a host command"),
        checkHealth: async () => assert.fail("Oversized request invoked a health check"),
      };
      const result = await processPendingRebuild({
        repoRoot: dir,
        brokerDir: dir,
        hostStateDir: join(dir, "host-state"),
        runner,
        approval: { id: "huge", digest },
      });
      assert.equal(result?.status, "rejected");
      assert.match(result.summary, /larger than 65536 bytes/);
      assert.ok(existsSync(join(dir, "rebuild-request.json")), "the request must be left in place");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires hostStateDir and keeps cooldown history out of the broker queue", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-state-"));
    try {
      const brokerDir = join(dir, "broker");
      const hostStateDir = join(dir, "host-state");
      mkdirSync(brokerDir, { recursive: true });
      const runner: BrokerCommandRunner = {
        exec: (cmd, args) => {
          if (cmd === "git" && args[0] === "status") return "";
          if (cmd === "git" && args[0] === "rev-parse") return "a".repeat(40);
          if (cmd === "docker" && args[0] === "inspect") return assert.fail("no image expected");
          if (args.includes("--stage-candidate")) {
            return 'PHOENIX_SLOT_RESULT={"slot":"green","previous":"blue"}';
          }
          if (args.includes("--activate-slot")) {
            return 'PHOENIX_SLOT_RESULT={"slot":"green","generation":2}';
          }
          return "";
        },
        checkHealth: async () => true,
      };
      const result = await processPendingRebuild({
        repoRoot: dir,
        brokerDir,
        hostStateDir,
        cooldownMs: 0,
        runner,
        approval: writeRequest(brokerDir),
      });
      assert.equal(result?.status, "succeeded");
      assert.ok(existsSync(join(hostStateDir, "broker-history.jsonl")));
      assert.equal(
        existsSync(join(brokerDir, "broker-history.jsonl")),
        false,
        "cooldown history must stay out of the container-writable queue",
      );
      await assert.rejects(
        processPendingRebuild({
          repoRoot: dir,
          brokerDir,
          hostStateDir: "",
          runner,
          approval: writeRequest(brokerDir, { id: "no-state" }),
        }),
        /hostStateDir is required/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
