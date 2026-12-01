import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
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

type SlotName = "blue" | "green";
type SlotTarget = { slot: SlotName; generation: number };
type HostApproval = { id: string; digest: string };

export interface BrokerCommandRunner {
  exec(cmd: string, args: string[], cwd: string): string;
  checkHealth(
    container: string,
    cwd: string,
    timeoutMs: number,
    target?: SlotTarget,
  ): Promise<boolean>;
}

export interface BrokerOptions {
  repoRoot: string;
  /** Bind-mounted request/result queue. Writable from inside the container. */
  brokerDir: string;
  /**
   * Host-only state (cooldown history, deploy lock). Required on purpose: falling back to
   * `brokerDir` would let anything with container write access rewrite the cooldown history.
   */
  hostStateDir: string;
  /**
   * Compose files to pass as `-f` in order, mirroring how an overlay deployment was started
   * (`docker compose -f docker-compose.yml -f docker-compose.tailscale.yml …`). Defaults to
   * `COMPOSE_FILE` from the environment, then to "no -f", which makes compose read its defaults.
   */
  composeFiles?: string[];
  containerName?: string;
  approval?: HostApproval;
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
  if (!VALID_GIT_REF.test(ref)) return false;
  if (ref.startsWith("-") || ref.startsWith("/") || ref.endsWith("/")) return false;
  if (ref.includes("..") || ref.includes("//") || ref.endsWith(".lock")) return false;
  return true;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  renameSync(tmp, filePath);
}

// Query from inside the container so this also works with no published port.
const CHECK_WORKER = `
  const target = JSON.parse(process.argv[1]);
  const port = process.env.PHOENIX_DASHBOARD_PORT || "3030";
  const token = process.env.PHOENIX_DASHBOARD_TOKEN;
  const response = await fetch("http://127.0.0.1:" + port + "/api/status", {
    headers: token ? { Authorization: "Bearer " + token } : {},
    signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) process.exit(1);
  const { process: worker, heartbeat, deployState } = await response.json();
  if (!worker?.healthy || !worker.pid ||
      heartbeat?.pid !== worker.pid || heartbeat.slot !== deployState.activeSlot ||
      heartbeat.generation !== deployState.generation ||
      heartbeat.ts < worker.startedAt || heartbeat.ts > Date.now() ||
      heartbeat.ageMs > Number(process.env.PHOENIX_HEARTBEAT_STALE_MS || 15000) ||
      (target && (deployState.activeSlot !== target.slot ||
        deployState.generation !== target.generation))) process.exit(1);
`;

function defaultRunner(): BrokerCommandRunner {
  return {
    exec(cmd: string, args: string[], cwd: string): string {
      return execFileSync(cmd, args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    },
    async checkHealth(container, cwd, timeoutMs, target) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          execFileSync(
            "docker",
            [
              "exec",
              container,
              "node",
              "--input-type=module",
              "-e",
              CHECK_WORKER,
              JSON.stringify(target ?? null),
            ],
            { cwd, stdio: "ignore", timeout: 5_000 },
          );
          return true;
        } catch {
          await new Promise((finish) => setTimeout(finish, 1_000));
        }
      }
      return false;
    },
  };
}

/** A rebuild request is a small JSON object; anything bigger is not one. */
export const MAX_REQUEST_BYTES = 64 * 1024;

/**
 * Read the request with a hard byte cap. The bound is enforced twice — on `fstat` size and on the
 * bytes actually read — because the file can grow between the two (it is written by another process).
 */
function readRequest(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Deploy request must be a regular file.");
    if (stat.size > MAX_REQUEST_BYTES) {
      throw new Error(`Deploy request is larger than ${String(MAX_REQUEST_BYTES)} bytes.`);
    }
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, MAX_REQUEST_BYTES) + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const chunk = readSync(fd, buffer, filled, buffer.length - filled, filled);
      if (chunk === 0) break;
      filled += chunk;
    }
    if (filled > MAX_REQUEST_BYTES) {
      throw new Error(`Deploy request is larger than ${String(MAX_REQUEST_BYTES)} bytes.`);
    }
    return buffer.subarray(0, filled).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Compose files to reproduce the operator's own invocation. `COMPOSE_FILE` is how an overlay
 * deployment (e.g. `docker-compose.tailscale.yml`) tells every `docker compose` call to include it;
 * ignoring it here would recreate `phoenix` without the Tailscale sidecar and publish host ports.
 */
export function composeFilesFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.COMPOSE_FILE?.trim();
  if (!raw) return [];
  const separator =
    env.COMPOSE_PATH_SEPARATOR?.trim() || (process.platform === "win32" ? ";" : ":");
  return raw
    .split(separator)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export interface DeployLockOwner {
  pid: number;
  host?: string;
  startedAt?: number;
}

export interface DeployLockOptions {
  pid?: number;
  /** Liveness probe for a recorded owner PID. Defaults to `process.kill(pid, 0)`. */
  isAlive?: (pid: number) => boolean;
  now?: () => number;
  /** A lock directory with no owner file younger than this is treated as held, not stale. */
  graceMs?: number;
  host?: string;
}

export interface DeployLock {
  path: string;
  /** Set when a lock left behind by a dead process had to be removed. */
  recoveredStaleOwner: DeployLockOwner | null;
  release(): void;
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLockOwner(lockPath: string): DeployLockOwner | null {
  try {
    const parsed = JSON.parse(
      readFileSync(join(lockPath, "owner.json"), "utf8"),
    ) as DeployLockOwner;
    if (typeof parsed?.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Take the single-deploy lock. `mkdir` is the atomic primitive (it fails with EEXIST for everyone
 * but one caller), but a directory alone cannot tell a crashed deploy from a running one: the owner
 * PID is written inside it, and a lock whose owner is gone is recovered instead of blocking every
 * future deploy until someone notices (#110).
 */
export function acquireDeployLock(lockPath: string, options: DeployLockOptions = {}): DeployLock {
  const pid = options.pid ?? process.pid;
  const isAlive = options.isAlive ?? defaultIsAlive;
  const now = options.now ?? Date.now;
  const graceMs = options.graceMs ?? 10_000;
  let recoveredStaleOwner: DeployLockOwner | null = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      mkdirSync(lockPath);
      writeJsonAtomic(join(lockPath, "owner.json"), {
        pid,
        host: options.host ?? hostname(),
        startedAt: now(),
      });
      return {
        path: lockPath,
        recoveredStaleOwner,
        release() {
          rmSync(lockPath, { recursive: true, force: true });
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = readLockOwner(lockPath);
      if (owner !== null && isAlive(owner.pid)) {
        throw new Error(
          `Another deploy (pid ${String(owner.pid)} on ${owner.host ?? "this host"}) holds ${lockPath}.`,
          { cause: error },
        );
      }
      let ageMs = Number.POSITIVE_INFINITY;
      try {
        ageMs = now() - statSync(lockPath).mtimeMs;
      } catch {
        // Vanished between EEXIST and stat: the owner released it, retry the mkdir.
      }
      if (owner === null && ageMs < graceMs) {
        throw new Error(`${lockPath} is held but its owner file is not written yet.`, {
          cause: error,
        });
      }
      // Owner is gone (or never recorded, past the grace window): drop it and retry once.
      recoveredStaleOwner = owner;
      rmSync(lockPath, { recursive: true, force: true });
    }
  }
  throw new Error(`Could not acquire ${lockPath}; another deploy won the race.`);
}

function requestDigest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function readSlotResult(output: string): Record<string, unknown> {
  const marker = "PHOENIX_SLOT_RESULT=";
  const line = output.split(/\r?\n/).findLast((entry) => entry.startsWith(marker));
  if (!line) throw new Error("Bootstrap did not report a slot result.");
  return JSON.parse(line.slice(marker.length)) as Record<string, unknown>;
}

function isSlot(value: unknown): value is SlotName {
  return value === "blue" || value === "green";
}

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
  const compose = (...args: string[]) =>
    runner.exec(
      "docker",
      ["compose", ...composeFiles.flatMap((file) => ["-f", file]), ...args],
      options.repoRoot,
    );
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
