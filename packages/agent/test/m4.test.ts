import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type AgentConfig, PhoenixConfigStore, readAuditEvents } from "@pi-phoenix/core";
import { listBackupSets, pruneBackupSets } from "@pi-phoenix/backups";
import { type ApprovalRequest, checkApprovalRequired } from "../src/approvals.ts";
import { createPhoenixRuntime } from "../src/runtime.ts";

function makeTempConfig(dir: string): AgentConfig {
  const dataDir = join(dir, "runtime", "data");
  const liveDir = join(dir, "live");
  const stagingDir = join(dir, "staging");
  const workspaceDir = join(dir, "workspace");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(liveDir, { recursive: true });
  mkdirSync(stagingDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  return {
    telegramBotToken: "test-token",
    allowedTelegramUserId: 1001,
    provider: "faux",
    modelId: "faux-1",
    dataDir,
    liveDir,
    stagingDir,
    workspaceDir,
    slot: "blue",
    generation: 1,
    heartbeatIntervalMs: 60_000,
    headless: true,
  };
}

describe("M4: Approval Gates, Live Progress, Usage & SQLite Backups", () => {
  it(
    "accepts a previously delivered approval button after reopening SQLite",
    { timeout: 5_000 },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "phoenix-approval-reopen-"));
      let runtime: Awaited<ReturnType<typeof createPhoenixRuntime>> | undefined;
      try {
        const cfg = makeTempConfig(dir);
        new PhoenixConfigStore(cfg).update((prev) => ({
          ...prev,
          approvals: { enabled: true, timeoutSeconds: 60, tools: ["current_time"] },
        }));
        const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
        const models = createModels();
        models.setProvider(faux.provider);
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall("current_time", {}), { stopReason: "toolUse" }),
          fauxAssistantMessage("Time confirmed."),
        ]);
        const request = Promise.withResolvers<ApprovalRequest>();
        runtime = await createPhoenixRuntime({
          config: cfg,
          models,
          onSwapRequested: () => undefined,
          onApprovalRequested: async (approval) => request.resolve(approval),
        });
        const pending = runtime.prompt("Check time", { requestId: "approval-reopen" });
        void pending.catch(() => undefined);
        const original = await request.promise;
        await runtime.close();

        runtime = await createPhoenixRuntime({
          config: cfg,
          models,
          onSwapRequested: () => undefined,
        });
        const decision = await runtime.resolveApproval(original.requestId, true, "1001");
        assert.equal(decision.status, "delivered");
        assert.equal(
          await runtime.prompt("Check time", { requestId: "approval-reopen" }),
          "Time confirmed.",
        );
        assert.equal((await runtime.resolveApproval(original.requestId, false, "1001")).ok, false);
      } finally {
        await runtime?.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("parks risky tool calls durably until owner approves or denies via Signal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-m4-approvals-"));
    let runtime: Awaited<ReturnType<typeof createPhoenixRuntime>> | undefined;
    try {
      const cfg = makeTempConfig(dir);
      const store = new PhoenixConfigStore(cfg);
      store.update((prev) => ({
        ...prev,
        approvals: {
          enabled: true,
          timeoutSeconds: 60,
          tools: ["current_time"],
          bashPatterns: ["\\bgit\\s+push\\b.*--force"],
        },
      }));

      // Verify pattern matching helper
      const bashMatch = checkApprovalRequired(
        "bash",
        { command: "git push origin main --force" },
        store.get(),
      );
      assert.equal(bashMatch.required, true);
      const bashSafe = checkApprovalRequired("bash", { command: "git status" }, store.get());
      assert.equal(bashSafe.required, false);

      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      const seenToolResults: string[] = [];
      faux.setResponses([
        // Run 1: approved
        fauxAssistantMessage(fauxToolCall("current_time", {}), { stopReason: "toolUse" }),
        (ctx) => {
          const last = ctx.messages[ctx.messages.length - 1] as { content?: { text?: string }[] };
          seenToolResults.push(last?.content?.[0]?.text ?? "");
          return fauxAssistantMessage("Time approved.");
        },
        // Run 2: denied
        fauxAssistantMessage(fauxToolCall("current_time", {}), { stopReason: "toolUse" }),
        (ctx) => {
          const last = ctx.messages[ctx.messages.length - 1] as { content?: { text?: string }[] };
          seenToolResults.push(last?.content?.[0]?.text ?? "");
          return fauxAssistantMessage("Time denied.");
        },
      ]);

      const requests: ApprovalRequest[] = [];
      let nextAllow = true;
      runtime = await createPhoenixRuntime({
        config: cfg,
        models,
        onSwapRequested: () => undefined,
        onApprovalRequested: async (req) => {
          requests.push(req);
          await runtime!.resolveApproval(
            req.requestId,
            nextAllow,
            "1001",
            nextAllow ? undefined : "nope",
          );
        },
      });

      // 1. Approve flow
      const progressEvents: string[] = [];
      const reply1 = await runtime.prompt("Check time", {
        requestId: "ap-1",
        onProgress: (status) => progressEvents.push(status),
      });
      assert.equal(reply1, "Time approved.");
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.toolName, "current_time");
      assert.ok(seenToolResults[0] && !seenToolResults[0].includes("denied"));
      assert.ok(progressEvents.length > 0, "Expected live progress updates during prompt");

      // 2. Deny flow
      nextAllow = false;
      const reply2 = await runtime.prompt("Check time again", { requestId: "ap-2" });
      assert.equal(reply2, "Time denied.");
      assert.equal(requests.length, 2);
      assert.match(seenToolResults[1] ?? "", /denied by owner approval gate: nope/i);

      // 3. Usage snapshot written & readable
      const usage = await runtime.getUsage();
      assert.ok(typeof usage.totals.totalTokens === "number");
      assert.ok(existsSync(join(cfg.dataDir, "usage-snapshot.json")));
    } finally {
      await runtime?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates online SQLite VACUUM INTO backups, prunes retention, and logs audit events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-m4-backups-"));
    let runtime: Awaited<ReturnType<typeof createPhoenixRuntime>> | undefined;
    try {
      const cfg = makeTempConfig(dir);
      const store = new PhoenixConfigStore(cfg);
      store.update((prev) => ({
        ...prev,
        backups: { enabled: true, intervalHours: 24, retainCount: 2 },
      }));

      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([fauxAssistantMessage("Backed up!")]);

      runtime = await createPhoenixRuntime({
        config: cfg,
        models,
        onSwapRequested: () => undefined,
      });

      await runtime.prompt("Hello before backup", { requestId: "bk-1" });

      const b1 = await runtime.createBackup();
      assert.ok(existsSync(b1.path));
      assert.ok(b1.sizeBytes > 0);

      // Create two more with tiny delay so timestamps differ. `createBackup()` is async since
      // #116 (worker-thread copy); the delay is what makes the *stamps* differ, not the await.
      await new Promise((r) => setTimeout(r, 15));
      await runtime.createBackup();
      await new Promise((r) => setTimeout(r, 15));
      const b3 = await runtime.createBackup();

      assert.ok(existsSync(b3.path));
      // A backup is now a *set* (#57): agent + memory + telegram sqlite files and the config, all
      // sharing one stamp, so retention counts sets rather than individual files.
      const sets = listBackupSets(join(dir, "runtime", "backups"));
      assert.equal(sets.length, 2, "Expected retainCount=2 to prune the oldest set");
      assert.match(b3.name, /^agent-/, "createBackup returns the agent snapshot of the newest set");
      const status = runtime.backupStatus();
      assert.equal(status.sets, 2);
      assert.equal(status.enabled, true);
      assert.equal(typeof status.ageHours, "number");

      // Extra prune call with retainCount=1
      const pruned = pruneBackupSets(join(dir, "runtime", "backups"), 1);
      assert.ok(pruned.length >= 1);
      assert.equal(listBackupSets(join(dir, "runtime", "backups")).length, 1);

      const audit = readAuditEvents(join(cfg.dataDir, "deploy-history.jsonl"), 10);
      assert.ok(audit.length >= 3);
      assert.equal(audit[0]?.type, "backup");
    } finally {
      await runtime?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("always requires owner approval for phoenix_request_rebuild and queues rebuild-request.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-m4-rebuild-"));
    let runtime: Awaited<ReturnType<typeof createPhoenixRuntime>> | undefined;
    try {
      const cfg = makeTempConfig(dir);
      const brokerDir = join(dir, "broker");
      cfg.brokerDir = brokerDir;

      // Note: approvals.enabled stays FALSE (default), yet phoenix_request_rebuild MUST still park for approval
      const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
      const models = createModels();
      models.setProvider(faux.provider);

      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("phoenix_request_rebuild", {
            ref: "main",
            reason: "Apply watchdog fix",
          }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Rebuild queued."),
      ]);

      const requests: ApprovalRequest[] = [];
      runtime = await createPhoenixRuntime({
        config: cfg,
        models,
        onSwapRequested: () => undefined,
        onApprovalRequested: async (req) => {
          requests.push(req);
          await runtime!.resolveApproval(req.requestId, true, "1001");
        },
      });

      const reply = await runtime.prompt("Rebuild container from main", { requestId: "rb-1" });
      assert.equal(reply, "Rebuild queued.");
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.toolName, "phoenix_request_rebuild");
      assert.ok(existsSync(join(brokerDir, "rebuild-request.json")));
    } finally {
      await runtime?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
