import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createComposeRunner,
  composeFilesFromEnv,
  defaultRunner,
  isSlot,
  readSlotResult,
  type SlotName,
  type SlotTarget,
} from "./broker/compose.ts";
import { writeJsonAtomic } from "./broker/files.ts";
import { acquireDeployLock } from "./broker/lock.ts";
import {
  isValidRef,
  MAX_REQUEST_BYTES,
  readRequest,
  requestDigest,
  SHA_REGEX,
  type BrokerRebuildRequest,
  type BrokerRebuildResult,
} from "./broker/request.ts";
import type { BrokerOptions } from "./broker/types.ts";

export { writeJsonAtomic, composeFilesFromEnv, acquireDeployLock, MAX_REQUEST_BYTES };
export type {
  BrokerCommandRunner,
  BrokerOptions,
  BrokerRebuildRequest,
  BrokerRebuildResult,
  DeployLock,
  DeployLockOptions,
  DeployLockOwner,
} from "./broker/index.ts";

function recordResult(options: BrokerOptions, result: BrokerRebuildResult): void {
  const historyDir = options.hostStateDir;
  mkdirSync(historyDir, { recursive: true });
  appendFileSync(join(historyDir, "broker-history.jsonl"), `${JSON.stringify(result)}\n`, "utf8");
  writeJsonAtomic(join(options.brokerDir, "rebuild-result.json"), result);
}

function readLastSuccessTimestamp(brokerDir: string): number {
  const historyPath = join(brokerDir, "broker-history.jsonl");
  if (!existsSync(historyPath)) return 0;
  try {
    const lines = readFileSync(historyPath, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      const parsed = JSON.parse(lines[i]!) as Partial<BrokerRebuildResult>;
      if (parsed.status === "succeeded" && typeof parsed.completedAt === "number") {
        return parsed.completedAt;
      }
    }
  } catch {
    // Ignore malformed history
  }
  return 0;
}

/**
 * Inspect `brokerDir/rebuild-request.json` and, if present, validate and execute
 * a safe host-side Docker rebuild with automatic rollback on failed healthcheck.
 */
export async function processPendingRebuild(
  options: BrokerOptions,
): Promise<BrokerRebuildResult | null> {
  const requestPath = join(options.brokerDir, "rebuild-request.json");
  if (!options.approval || !existsSync(requestPath)) {
    return null;
  }

  if (typeof options.hostStateDir !== "string" || options.hostStateDir.trim() === "") {
    throw new Error(
      "hostStateDir is required: cooldown history must not fall back to the container-writable broker queue.",
    );
  }

  const now = options.now ?? Date.now;
  const runner = options.runner ?? defaultRunner();
  const containerName = options.containerName ?? "pi-phoenix";
  const allowedRefs = options.allowedRefs ?? ["main", "origin/main"];
  const maxAgeMs = options.maxAgeMs ?? 15 * 60_000;
  const cooldownMs = options.cooldownMs ?? 60_000;
  const healthTimeoutMs = options.healthTimeoutMs ?? 45_000;

  let requested: string;
  try {
    requested = readRequest(requestPath);
  } catch (error) {
    // An oversized or unreadable request is refused, not processed, and the file is left alone
    // so the owner can inspect it.
    const res: BrokerRebuildResult = {
      id: `rejected-${String(now())}`,
      status: "rejected",
      ref: "",
      summary: `Request rejected: ${error instanceof Error ? error.message : String(error)}`,
      completedAt: now(),
    };
    recordResult(options, res);
    return res;
  }
  if (requestDigest(requested) !== options.approval.digest) return null;
  let req: BrokerRebuildRequest;
  try {
    req = JSON.parse(requested) as BrokerRebuildRequest;
  } catch {
    return null;
  }
  if (req?.id !== options.approval.id) return null;

  // Claim the file before acting, and recheck the bytes in case the agent
  // replaced it between verification and the claim.
  const claimed = join(options.brokerDir, `.claimed-${randomUUID()}`);
  try {
    renameSync(requestPath, claimed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    if (requestDigest(readRequest(claimed)) !== options.approval.digest) {
      try {
        linkSync(claimed, requestPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      return null;
    }
  } finally {
    unlinkSync(claimed);
  }

  const reject = (summary: string): BrokerRebuildResult => {
    const res: BrokerRebuildResult = {
      id: typeof req.id === "string" && req.id ? req.id : `rejected-${now()}`,
      status: "rejected",
      ref: typeof req.ref === "string" ? req.ref : "",
      summary,
      completedAt: now(),
    };
    recordResult(options, res);
    return res;
  };

  if (req.approvedByOwner !== true) {
    return reject("Request rejected: missing approvedByOwner=true.");
  }
  if (typeof req.ref !== "string" || !isValidRef(req.ref)) {
    return reject(`Request rejected: invalid git ref "${String(req.ref)}".`);
  }
  if (
    !Number.isFinite(req.requestedAt) ||
    req.requestedAt > now() ||
    now() - req.requestedAt > maxAgeMs
  ) {
    return reject("Request rejected: stale request exceeded maxAgeMs.");
  }

  const lastBuildAt = readLastSuccessTimestamp(options.hostStateDir);
  if (lastBuildAt > 0 && now() - lastBuildAt < cooldownMs) {
    return reject(`Request rejected: rebuild cooldown (${Math.round(cooldownMs / 1000)}s) active.`);
  }

  const isExplicitlyAllowed = allowedRefs.includes(req.ref);
  const isSha = SHA_REGEX.test(req.ref);
  if (!isExplicitlyAllowed && !isSha) {
    return reject(
      `Request rejected: ref "${req.ref}" is not in allowed refs (${allowedRefs.join(", ")}) or a 40-char commit SHA.`,
    );
  }

  // Refuse to clobber uncommitted edits on the host repository
  const dirty = runner.exec("git", ["status", "--porcelain"], options.repoRoot);
  if (dirty.length > 0) {
    return reject("Request rejected: host repository working tree has uncommitted changes.");
  }

  let previousImageId = "";
  let imageTag = "";
  try {
    previousImageId = runner.exec(
      "docker",
      ["inspect", "--format", "{{.Image}}", containerName],
      options.repoRoot,
    );
    imageTag = runner.exec(
      "docker",
      ["inspect", "--format", "{{.Config.Image}}", containerName],
      options.repoRoot,
    );
  } catch {
    // Container may not exist yet on first run
  }

  let resolvedSha = "";
  try {
    runner.exec("git", ["fetch", "origin", "--prune"], options.repoRoot);
    if (isSha) {
      // Ensure requested SHA is reachable from origin/main (reviewed/pushed commit)
      runner.exec("git", ["merge-base", "--is-ancestor", req.ref, "origin/main"], options.repoRoot);
      resolvedSha = req.ref;
      runner.exec("git", ["checkout", "main"], options.repoRoot);
      runner.exec("git", ["merge", "--ff-only", resolvedSha], options.repoRoot);
    } else {
      const target = req.ref.startsWith("origin/") ? req.ref : `origin/${req.ref}`;
      resolvedSha = runner.exec("git", ["rev-parse", target], options.repoRoot);
      const localBranch = req.ref.replace(/^origin\//, "");
      runner.exec("git", ["checkout", localBranch], options.repoRoot);
      runner.exec("git", ["merge", "--ff-only", target], options.repoRoot);
    }
    if (runner.exec("git", ["rev-parse", "HEAD"], options.repoRoot) !== resolvedSha) {
      throw new Error("The host checkout does not match the requested commit.");
    }
  } catch (err) {
    return reject(
      `Git fetch/verify failed for "${req.ref}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const composeFiles = options.composeFiles ?? composeFilesFromEnv();
  const compose = createComposeRunner(runner, options.repoRoot, composeFiles);
  const bootstrap = (...args: string[]) =>
    readSlotResult(
      compose(
        "run",
        "--rm",
        "--no-deps",
        "--pull",
        "never",
        "-T",
        "--user",
        "phoenix",
        "--entrypoint",
        "node",
        "phoenix",
        "packages/watchdog/src/bootstrap.ts",
        ...args,
      ),
    );
  const activate = (slot: SlotName, restore = false): SlotTarget => {
    const result = bootstrap(restore ? "--restore-slot" : "--activate-slot", slot);
    if (result.slot !== slot || typeof result.generation !== "number") {
      throw new Error("Bootstrap did not confirm slot activation.");
    }
    return { slot, generation: result.generation };
  };

  let deploymentStarted = false;
  let previousSlot: SlotName | undefined;
  try {
    compose("build", "phoenix");
    deploymentStarted = true;
    let candidate: SlotTarget | undefined;
    if (req.resyncSlots !== false) {
      compose("stop", "phoenix");
      const staged = bootstrap("--stage-candidate");
      if (!isSlot(staged.slot) || !isSlot(staged.previous) || staged.slot === staged.previous) {
        throw new Error("Bootstrap did not report distinct candidate and previous slots.");
      }
      previousSlot = staged.previous;
      candidate = activate(staged.slot);
    }
    compose("up", "-d", "--no-build", "--force-recreate", "phoenix");

    if (!(await runner.checkHealth(containerName, options.repoRoot, healthTimeoutMs, candidate))) {
      throw new Error(`The expected agent did not become ready after ${healthTimeoutMs}ms.`);
    }

    const okResult: BrokerRebuildResult = {
      id: req.id,
      status: "succeeded",
      ref: req.ref,
      resolvedSha,
      summary: `Rebuilt & verified healthy (${req.reason})`,
      completedAt: now(),
    };
    recordResult(options, okResult);
    return okResult;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (deploymentStarted && previousImageId && imageTag) {
      try {
        compose("stop", "phoenix");
        // Use the new image's bootstrap command before restoring the old tag.
        const restored = previousSlot === undefined ? undefined : activate(previousSlot, true);
        runner.exec("docker", ["tag", previousImageId, imageTag], options.repoRoot);
        compose("up", "-d", "--no-build", "--force-recreate", "phoenix");
        if (
          !(await runner.checkHealth(containerName, options.repoRoot, healthTimeoutMs, restored))
        ) {
          throw new Error("The previous agent did not become ready after restoring the image.", {
            cause: err,
          });
        }
        const rolledBackResult: BrokerRebuildResult = {
          id: req.id,
          status: "rolled_back",
          ref: req.ref,
          resolvedSha,
          summary: `Rebuild failed (${errMsg}); restored previous image ${previousImageId.slice(0, 19)}.`,
          completedAt: now(),
        };
        recordResult(options, rolledBackResult);
        return rolledBackResult;
      } catch (rbErr) {
        const failedResult: BrokerRebuildResult = {
          id: req.id,
          status: "failed",
          ref: req.ref,
          resolvedSha,
          summary: `Rebuild failed (${errMsg}) and rollback also failed (${rbErr instanceof Error ? rbErr.message : String(rbErr)}).`,
          completedAt: now(),
        };
        recordResult(options, failedResult);
        return failedResult;
      }
    }

    const failedResult: BrokerRebuildResult = {
      id: req.id,
      status: "failed",
      ref: req.ref,
      resolvedSha,
      summary: `Rebuild failed: ${errMsg}`,
      completedAt: now(),
    };
    recordResult(options, failedResult);
    return failedResult;
  }
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(process.env.PHOENIX_REPO_ROOT ?? resolve(thisDir, ".."));
  const brokerDir = resolve(process.env.PHOENIX_BROKER_DIR ?? join(repoRoot, ".phoenix-broker"));
  const allowedRefs = process.env.PHOENIX_BROKER_ALLOW_REFS?.split(",")
    .map((s) => s.trim())
    .filter(Boolean) ?? ["main", "origin/main"];
  mkdirSync(brokerDir, { recursive: true });

  const args = process.argv.slice(2);
  if (args[0] === "--approve" && args[1] && args[2] && args.length === 3) {
    const approval = { id: args[1], digest: args[2] };
    try {
      const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
        cwd: repoRoot,
        encoding: "utf8",
      }).trim();
      const hostStateDir = join(gitDir, "phoenix-broker");
      mkdirSync(hostStateDir, { recursive: true });
      const lock = acquireDeployLock(join(hostStateDir, "deploy-active"));
      if (lock.recoveredStaleOwner !== null) {
        const owner = lock.recoveredStaleOwner;
        console.error(
          `[deploy-broker] Recovered a stale deploy lock left by pid ${String(owner.pid)}.`,
        );
      }
      let result: BrokerRebuildResult | null;
      try {
        result = await processPendingRebuild({
          repoRoot,
          brokerDir,
          hostStateDir,
          allowedRefs,
          approval,
          composeFiles: composeFilesFromEnv(),
        });
      } finally {
        lock.release();
      }
      if (!result) {
        console.error("[deploy-broker] No pending request matches the approved ID and digest.");
        process.exitCode = 1;
      } else {
        console.log(JSON.stringify(result));
        if (result.status !== "succeeded") process.exitCode = 1;
      }
    } catch (error) {
      console.error("[deploy-broker] Approval failed:", error);
      process.exitCode = 1;
    }
  } else if (args.length === 0 || (args.length === 1 && args[0] === "--once")) {
    let lastDigest: string | undefined;
    const showPending = () => {
      const requestPath = join(brokerDir, "rebuild-request.json");
      if (!existsSync(requestPath)) return;
      const content = readRequest(requestPath);
      const digest = requestDigest(content);
      if (digest === lastDigest) return;
      lastDigest = digest;
      // Print JSON so untrusted request fields cannot inject terminal control sequences.
      console.log(JSON.stringify({ digest, request: JSON.parse(content) }));
    };
    const inspect = () => {
      try {
        showPending();
      } catch (error) {
        console.error("[deploy-broker] Pending request could not be read:", error);
      }
    };
    inspect();
    if (args.length === 0) setInterval(inspect, 5_000);
  } else {
    console.error("Usage: host-deploy-broker.ts --once | --approve <id> <digest>");
    process.exitCode = 1;
  }
}
