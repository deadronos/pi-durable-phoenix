import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  type BrokerCommandRunner,
  type BrokerRebuildResult,
  processPendingRebuild,
} from "../../../deploy/host-deploy-broker.ts";

describe("Host Deploy Broker (#13)", () => {
  it("rejects unapproved, stale, disallowed-ref, or dirty-tree requests safely", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-reject-"));
    try {
      const writeReq = (payload: unknown) =>
        writeFileSync(join(dir, "rebuild-request.json"), JSON.stringify(payload), "utf8");

      const cleanRunner: BrokerCommandRunner = {
        exec: () => "",
        checkHealth: async () => true,
      };

      // 1. Missing approvedByOwner
      writeReq({
        id: "r1",
        ref: "main",
        reason: "test",
        resyncSlots: true,
        approvedByOwner: false,
        requestedAt: Date.now(),
      });
      const res1 = await processPendingRebuild({
        repoRoot: dir,
        brokerDir: dir,
        runner: cleanRunner,
      });
      assert.equal(res1?.status, "rejected");
      assert.equal(existsSync(join(dir, "rebuild-request.json")), false);

      // 2. Disallowed branch ref
      writeReq({
        id: "r2",
        ref: "evil-branch",
        reason: "test",
        resyncSlots: true,
        approvedByOwner: true,
        requestedAt: Date.now(),
      });
      const res2 = await processPendingRebuild({
        repoRoot: dir,
        brokerDir: dir,
        runner: cleanRunner,
      });
      assert.equal(res2?.status, "rejected");
      assert.match(res2?.summary ?? "", /not in allowed refs/);

      // 3. Dirty host working tree
      const dirtyRunner: BrokerCommandRunner = {
        exec: (cmd, args) => (cmd === "git" && args[0] === "status" ? " M Dockerfile" : ""),
        checkHealth: async () => true,
      };
      writeReq({
        id: "r3",
        ref: "main",
        reason: "test",
        resyncSlots: true,
        approvedByOwner: true,
        requestedAt: Date.now(),
      });
      const res3 = await processPendingRebuild({
        repoRoot: dir,
        brokerDir: dir,
        runner: dirtyRunner,
      });
      assert.equal(res3?.status, "rejected");
      assert.match(res3?.summary ?? "", /uncommitted changes/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("executes rebuild + slot resync on approved request and rolls back if /healthz fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-broker-exec-"));
    try {
      const commands: string[] = [];
      let healthOk = true;
      const mockRunner: BrokerCommandRunner = {
        exec(cmd, args) {
          commands.push(`${cmd} ${args.join(" ")}`);
          if (cmd === "git" && args[0] === "status") return "";
          if (cmd === "git" && args[0] === "rev-parse") {
            return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
          }
          if (cmd === "docker" && args[0] === "inspect" && args[2] === "{{.Image}}") {
            return "sha256:previmage1234567890";
          }
          if (cmd === "docker" && args[0] === "inspect" && args[2] === "{{.Config.Image}}") {
            return "pi-durable-phoenix-phoenix";
          }
          return "";
        },
        async checkHealth() {
          return healthOk;
        },
      };

      // Happy path
      writeFileSync(
        join(dir, "rebuild-request.json"),
        JSON.stringify({
          id: "ok-1",
          ref: "main",
          reason: "Upgrade watchdog",
          resyncSlots: true,
          approvedByOwner: true,
          requestedAt: Date.now(),
        }),
        "utf8",
      );

      const okRes = await processPendingRebuild({
        repoRoot: dir,
        brokerDir: dir,
        cooldownMs: 0,
        runner: mockRunner,
      });
      assert.equal(okRes?.status, "succeeded");
      assert.ok(commands.includes("docker compose up -d --build"));
      assert.ok(commands.some((c) => c.includes("bootstrap.ts --force")));
      assert.ok(commands.includes("docker compose restart phoenix"));

      const persisted = JSON.parse(
        readFileSync(join(dir, "rebuild-result.json"), "utf8"),
      ) as BrokerRebuildResult;
      assert.equal(persisted.id, "ok-1");
      assert.equal(persisted.status, "succeeded");

      // Failed healthcheck triggers automatic rollback to previous image
      commands.length = 0;
      healthOk = false;
      writeFileSync(
        join(dir, "rebuild-request.json"),
        JSON.stringify({
          id: "rb-1",
          ref: "main",
          reason: "Broken image test",
          resyncSlots: false,
          approvedByOwner: true,
          requestedAt: Date.now(),
        }),
        "utf8",
      );

      const rbRes = await processPendingRebuild({
        repoRoot: dir,
        brokerDir: dir,
        cooldownMs: 0,
        runner: mockRunner,
      });
      assert.equal(rbRes?.status, "rolled_back");
      assert.ok(
        commands.includes("docker tag sha256:previmage1234567890 pi-durable-phoenix-phoenix"),
      );
      assert.ok(commands.includes("docker compose up -d --no-build"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
