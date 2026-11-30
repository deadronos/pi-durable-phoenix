import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface BrokerRebuildRequest {
  id: string;
  ref: string;
  reason: string;
  resyncSlots: boolean;
  approvedByOwner: boolean;
  requestedAt: number;
  requestedFromSlot?: string;
  requestedFromGeneration?: number;
}

export interface BrokerRebuildResult {
  id: string;
  status: "succeeded" | "rolled_back" | "rejected" | "failed";
  ref: string;
  resolvedSha?: string;
  summary: string;
  completedAt: number;
}

export interface BrokerCommandRunner {
  exec(cmd: string, args: string[], cwd: string): string;
  checkHealth(url: string, timeoutMs: number): Promise<boolean>;
}

export interface BrokerOptions {
  repoRoot: string;
  brokerDir: string;
  containerName?: string;
  healthUrl?: string;
  allowedRefs?: string[];
  maxAgeMs?: number;
  cooldownMs?: number;
  healthTimeoutMs?: number;
  now?: () => number;
  runner?: BrokerCommandRunner;
}

const VALID_GIT_REF = /^[a-zA-Z0-9._/-]{1,80}$/;
const SHA_REGEX = /^[0-9a-f]{40}$/i;

function isValidRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!VALID_GIT_REF.test(trimmed)) return false;
  if (trimmed.startsWith("-") || trimmed.startsWith("/") || trimmed.endsWith("/")) return false;
  if (trimmed.includes("..") || trimmed.includes("//") || trimmed.endsWith(".lock")) return false;
  return true;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

function defaultRunner(): BrokerCommandRunner {
  return {
    exec(cmd: string, args: string[], cwd: string): string {
      return execFileSync(cmd, args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    },
    async checkHealth(url: string, timeoutMs: number): Promise<boolean> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
          if (res.ok) return true;
        } catch {
          // Container still starting
        }
        await new Promise((r) => setTimeout(r, 1_500));
      }
      return false;
    },
  };
}

function recordResult(brokerDir: string, result: BrokerRebuildResult): void {
  writeJsonAtomic(join(brokerDir, "rebuild-result.json"), result);
  appendFileSync(join(brokerDir, "broker-history.jsonl"), `${JSON.stringify(result)}\n`, "utf8");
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
  if (!existsSync(requestPath)) {
    return null;
  }

  const now = options.now ?? Date.now;
  const runner = options.runner ?? defaultRunner();
  const containerName = options.containerName ?? "pi-phoenix";
  const healthUrl = options.healthUrl ?? "http://127.0.0.1:3030/healthz";
  const allowedRefs = options.allowedRefs ?? ["main", "origin/main"];
  const maxAgeMs = options.maxAgeMs ?? 15 * 60_000;
  const cooldownMs = options.cooldownMs ?? 60_000;
  const healthTimeoutMs = options.healthTimeoutMs ?? 45_000;

  let req: BrokerRebuildRequest;
  try {
    req = JSON.parse(readFileSync(requestPath, "utf8")) as BrokerRebuildRequest;
  } catch (err) {
    unlinkSync(requestPath);
    const res: BrokerRebuildResult = {
      id: `invalid-${now()}`,
      status: "rejected",
      ref: "",
      summary: `Malformed rebuild-request.json: ${err instanceof Error ? err.message : String(err)}`,
      completedAt: now(),
    };
    recordResult(options.brokerDir, res);
    return res;
  }

  // Always remove request file before running so a crash never loops endlessly
  unlinkSync(requestPath);

  const reject = (summary: string): BrokerRebuildResult => {
    const res: BrokerRebuildResult = {
      id: typeof req.id === "string" && req.id ? req.id : `rejected-${now()}`,
      status: "rejected",
      ref: typeof req.ref === "string" ? req.ref : "",
      summary,
      completedAt: now(),
    };
    recordResult(options.brokerDir, res);
    return res;
  };

  if (req.approvedByOwner !== true) {
    return reject("Request rejected: missing approvedByOwner=true.");
  }
  if (typeof req.ref !== "string" || !isValidRef(req.ref)) {
    return reject(`Request rejected: invalid git ref "${String(req.ref)}".`);
  }
  if (typeof req.requestedAt !== "number" || now() - req.requestedAt > maxAgeMs) {
    return reject("Request rejected: stale request exceeded maxAgeMs.");
  }

  const lastBuildAt = readLastSuccessTimestamp(options.brokerDir);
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
  } catch (err) {
    return reject(
      `Git fetch/verify failed for "${req.ref}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    runner.exec("docker", ["compose", "up", "-d", "--build"], options.repoRoot);
    if (req.resyncSlots !== false) {
      runner.exec(
        "docker",
        [
          "exec",
          "-u",
          "phoenix",
          containerName,
          "node",
          "packages/watchdog/src/bootstrap.ts",
          "--force",
        ],
        options.repoRoot,
      );
      runner.exec("docker", ["compose", "restart", "phoenix"], options.repoRoot);
    }

    const healthy = await runner.checkHealth(healthUrl, healthTimeoutMs);
    if (!healthy) {
      throw new Error(`Healthcheck ${healthUrl} failed after ${healthTimeoutMs}ms.`);
    }

    const okResult: BrokerRebuildResult = {
      id: req.id,
      status: "succeeded",
      ref: req.ref,
      resolvedSha,
      summary: `Rebuilt & verified healthy (${req.reason})`,
      completedAt: now(),
    };
    recordResult(options.brokerDir, okResult);
    return okResult;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (previousImageId && imageTag) {
      try {
        runner.exec("docker", ["tag", previousImageId, imageTag], options.repoRoot);
        runner.exec("docker", ["compose", "up", "-d", "--no-build"], options.repoRoot);
        const rolledBackResult: BrokerRebuildResult = {
          id: req.id,
          status: "rolled_back",
          ref: req.ref,
          resolvedSha,
          summary: `Rebuild failed (${errMsg}); restored previous image ${previousImageId.slice(0, 19)}.`,
          completedAt: now(),
        };
        recordResult(options.brokerDir, rolledBackResult);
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
        recordResult(options.brokerDir, failedResult);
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
    recordResult(options.brokerDir, failedResult);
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
  const once = process.argv.includes("--once");
  const pollMs = Number.parseInt(process.env.PHOENIX_BROKER_POLL_MS ?? "5000", 10) || 5_000;

  mkdirSync(brokerDir, { recursive: true });
  console.log(
    `[deploy-broker] Watching ${brokerDir} (repo=${repoRoot}, allowedRefs=${allowedRefs.join(",")}, mode=${once ? "once" : "watch"})`,
  );

  const tick = async () => {
    const result = await processPendingRebuild({
      repoRoot,
      brokerDir,
      allowedRefs,
    });
    if (result) {
      console.log(`[deploy-broker] Request ${result.id}: ${result.status} — ${result.summary}`);
    }
  };

  if (once) {
    void tick();
  } else {
    let running = false;
    const loop = async () => {
      if (running) return;
      running = true;
      try {
        await tick();
      } catch (err) {
        console.error("[deploy-broker] Tick error:", err);
      } finally {
        running = false;
      }
    };
    void loop();
    setInterval(() => {
      void loop();
    }, pollMs);
  }
}
