import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { type AuditEvent, readAuditEvents } from "./backups.ts";
import type { SlotName } from "./ipc.ts";

const execFileAsync = promisify(execFile);

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", "runtime"]);
const MAX_FILES_PER_TREE = 4_000;
const MAX_HASHED_FILE_BYTES = 2 * 1024 * 1024;
const GIT_TIMEOUT_MS = 4_000;

export const DEPLOY_PACKAGES = ["core", "channel-telegram", "agent"] as const;

export interface TreeDiff {
  equal: boolean;
  checked: number;
  modified: string[];
  onlyA: string[];
  onlyB: string[];
  error?: string;
  /** The walk stopped at MAX_FILES_PER_TREE, so `equal` may be optimistic (#121). */
  truncated?: boolean;
}

export interface OriginRef {
  ref: string;
  commit: string | null;
  error?: string;
}

export interface DeployReportInput {
  dataDir: string;
  slot: SlotName;
  generation: number;
  liveDir: string;
  stagingDir: string;
  workspaceDir?: string;
  historyLimit?: number;
  timeZone?: string;
}

export interface DeployReport {
  slot: SlotName;
  generation: number;
  stagingDir: string;
  imageRoot: string | null;
  packagesCompared: string[];
  history: AuditEvent[];
  slotVsImage: TreeDiff | null;
  imageVsOrigin: TreeDiff | null;
  originMain: OriginRef;
  checkedAt: number;
  warnings: string[];
}

function sortStrings(values: Iterable<string>): string[] {
  return [...values].toSorted((a, b) => a.localeCompare(b));
}

async function runWithStdin(
  command: string,
  args: string[],
  input: string,
  timeoutMs: number,
): Promise<string> {
  return new Promise<string>((resolveRun, rejectRun) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectRun(new Error(`${command} timed out after ${String(timeoutMs)}ms`));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolveRun(stdout);
        return;
      }
      rejectRun(new Error(`${command} exited with ${String(code)}: ${stderr.trim()}`));
    });
    child.stdin.end(input);
  });
}

export interface FileScan {
  files: string[];
  /** More files existed than the cap allows; `files` is a prefix, not the whole tree. */
  truncated: boolean;
}

export function scanFilesRecursive(root: string, prefix = ""): FileScan {
  const absolute = prefix === "" ? root : join(root, prefix);
  if (!existsSync(absolute)) return { files: [], truncated: false };

  const collected: string[] = [];
  let truncated = false;
  const walk = (dirAbsolute: string, relDir: string): void => {
    let entries;
    try {
      entries = readdirSync(dirAbsolute, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(join(dirAbsolute, entry.name), relDir === "" ? entry.name : `${relDir}/${entry.name}`);
        continue;
      }
      if (!entry.isFile()) continue;
      collected.push(relDir === "" ? entry.name : `${relDir}/${entry.name}`);
      if (collected.length >= MAX_FILES_PER_TREE) {
        truncated = true;
        return;
      }
    }
  };

  walk(absolute, "");
  return { files: collected.toSorted((a, b) => a.localeCompare(b)), truncated };
}

export function listFilesRecursive(root: string, prefix = ""): string[] {
  return scanFilesRecursive(root, prefix).files;
}

function hashFileContents(absolutePath: string): string {
  try {
    const stat = statSync(absolutePath);
    if (stat.size > MAX_HASHED_FILE_BYTES) {
      return `large:${String(stat.size)}`;
    }
    return createHash("sha256").update(readFileSync(absolutePath)).digest("hex");
  } catch {
    return "unreadable";
  }
}

function hashTree(root: string): { hashes: Map<string, string>; truncated: boolean } {
  const scan = scanFilesRecursive(root);
  const hashes = new Map<string, string>();
  for (const relPath of scan.files) {
    hashes.set(relPath, hashFileContents(join(root, relPath)));
  }
  return { hashes, truncated: scan.truncated };
}

export function diffTrees(rootA: string, rootB: string): TreeDiff {
  if (!existsSync(rootA) || !existsSync(rootB)) {
    return {
      equal: false,
      checked: 0,
      modified: [],
      onlyA: [],
      onlyB: [],
      error: `Missing directory: ${!existsSync(rootA) ? rootA : rootB}`,
    };
  }

  const a = hashTree(rootA);
  const b = hashTree(rootB);
  const keys = sortStrings(new Set([...a.hashes.keys(), ...b.hashes.keys()]));

  const modified: string[] = [];
  const onlyA: string[] = [];
  const onlyB: string[] = [];

  for (const key of keys) {
    const left = a.hashes.get(key);
    const right = b.hashes.get(key);
    if (left === undefined) {
      onlyB.push(key);
      continue;
    }
    if (right === undefined) {
      onlyA.push(key);
      continue;
    }
    if (left !== right) modified.push(key);
  }

  const result: TreeDiff = {
    equal: modified.length === 0 && onlyA.length === 0 && onlyB.length === 0,
    checked: keys.length,
    modified,
    onlyA,
    onlyB,
  };
  if (a.truncated || b.truncated) result.truncated = true;
  return result;
}

function prefixDiff(diff: TreeDiff, prefix: string): TreeDiff {
  const withPrefix = (paths: string[]) => paths.map((path) => `${prefix}${path}`);
  const prefixed: TreeDiff = {
    equal: diff.equal,
    checked: diff.checked,
    modified: withPrefix(diff.modified),
    onlyA: withPrefix(diff.onlyA),
    onlyB: withPrefix(diff.onlyB),
  };
  if (diff.error !== undefined) prefixed.error = diff.error;
  if (diff.truncated === true) prefixed.truncated = true;
  return prefixed;
}

export function mergeTreeDiffs(diffs: TreeDiff[]): TreeDiff {
  const merged: TreeDiff = { equal: true, checked: 0, modified: [], onlyA: [], onlyB: [] };
  const errors: string[] = [];
  for (const diff of diffs) {
    merged.checked += diff.checked;
    merged.modified.push(...diff.modified);
    merged.onlyA.push(...diff.onlyA);
    merged.onlyB.push(...diff.onlyB);
    if (diff.error !== undefined) errors.push(diff.error);
  }
  merged.equal =
    errors.length === 0 &&
    merged.modified.length === 0 &&
    merged.onlyA.length === 0 &&
    merged.onlyB.length === 0;
  if (errors.length > 0) merged.error = errors.join("; ");
  if (diffs.some((diff) => diff.truncated === true)) merged.truncated = true;
  return merged;
}

interface GitBlobEntry {
  sha: string;
  path: string;
}

async function gitLsTree(repoRoot: string, ref: string, relPath: string): Promise<GitBlobEntry[]> {
  const { stdout } = await execFileAsync(
    "git",
    ["-C", repoRoot, "ls-tree", "-r", ref, "--", relPath],
    { timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
  );
  const entries: GitBlobEntry[] = [];
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    const tabIndex = line.indexOf("\t");
    if (tabIndex === -1) continue;
    const meta = line.slice(0, tabIndex).split(" ");
    const [mode, type, sha] = meta;
    if (mode === undefined || type !== "blob" || sha === undefined) continue;
    entries.push({ sha, path: line.slice(tabIndex + 1) });
  }
  return entries;
}

async function gitHashObjects(repoRoot: string, absolutePaths: string[]): Promise<string[]> {
  if (absolutePaths.length === 0) return [];
  const stdout = await runWithStdin(
    "git",
    ["-C", repoRoot, "hash-object", "--no-filters", "--stdin-paths"],
    `${absolutePaths.join("\n")}\n`,
    GIT_TIMEOUT_MS,
  );
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * Compare a working-tree directory against a git ref, using git's own blob hashes
 * so no checkout, archive or network access is required.
 */
export async function diffWorkingTreeVsGit(options: {
  repoRoot: string;
  ref: string;
  relPath: string;
  workRoot?: string;
}): Promise<TreeDiff> {
  const { repoRoot, ref, relPath } = options;
  const workRoot = options.workRoot ?? repoRoot;
  const workDir = join(workRoot, relPath);

  try {
    const gitEntries = await gitLsTree(repoRoot, ref, relPath);
    const gitHashes = new Map<string, string>();
    for (const entry of gitEntries) {
      gitHashes.set(entry.path, entry.sha);
    }

    const workScan = scanFilesRecursive(workDir);
    const workFiles = workScan.files;
    const absolutePaths = workFiles.map((rel) => join(workDir, rel));
    const hashes = await gitHashObjects(repoRoot, absolutePaths);

    const workHashes = new Map<string, string>();
    workFiles.forEach((rel, index) => {
      const sha = hashes[index];
      if (sha !== undefined) workHashes.set(`${relPath}/${rel}`, sha);
    });

    const keys = sortStrings(new Set([...gitHashes.keys(), ...workHashes.keys()]));
    const modified: string[] = [];
    const onlyA: string[] = [];
    const onlyB: string[] = [];

    for (const key of keys) {
      const committed = gitHashes.get(key);
      const working = workHashes.get(key);
      if (committed === undefined) {
        onlyB.push(key);
        continue;
      }
      if (working === undefined) {
        onlyA.push(key);
        continue;
      }
      if (committed !== working) modified.push(key);
    }

    const result: TreeDiff = {
      equal: modified.length === 0 && onlyA.length === 0 && onlyB.length === 0,
      checked: keys.length,
      modified,
      onlyA,
      onlyB,
    };
    if (workScan.truncated) result.truncated = true;
    return result;
  } catch (error) {
    return {
      equal: false,
      checked: 0,
      modified: [],
      onlyA: [],
      onlyB: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function resolveOriginMain(
  repoRoot: string,
  ref = "refs/remotes/origin/main",
): Promise<OriginRef> {
  const shortRef = ref.replace("refs/remotes/", "").replace("refs/heads/", "");
  try {
    const { stdout } = await execFileAsync("git", ["-C", repoRoot, "rev-parse", "--verify", ref], {
      timeout: GIT_TIMEOUT_MS,
    });
    const commit = stdout.trim();
    if (commit !== "") return { ref: shortRef, commit };
  } catch {
    // Fall through to ls-remote: the local ref may never have been fetched.
  }

  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", repoRoot, "ls-remote", "--heads", "origin", "main"],
      { timeout: GIT_TIMEOUT_MS },
    );
    const line = stdout.split("\n").find((entry) => entry.trim() !== "");
    const commit = line?.split("\t")[0]?.trim();
    if (commit !== undefined && commit !== "") return { ref: shortRef, commit };
    return { ref: shortRef, commit: null, error: "origin/main not found" };
  } catch (error) {
    return {
      ref: shortRef,
      commit: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function isGitRoot(dir: string | null | undefined): dir is string {
  return dir !== null && dir !== undefined && existsSync(join(dir, ".git"));
}

/**
 * The image tree has no `.git`. `PHOENIX_WORKSPACE_DIR` is the parent of the clone
 * (`.../workspace/pi-durable-phoenix`), not the clone itself, so also probe one level down.
 */
function findGitRoot(
  imageRoot: string | null,
  workspaceDir?: string,
  cloneDirName = "pi-durable-phoenix",
): string | null {
  if (isGitRoot(imageRoot)) return imageRoot;
  if (workspaceDir === undefined) return null;
  if (isGitRoot(workspaceDir)) return workspaceDir;

  const nested = join(workspaceDir, cloneDirName);
  if (isGitRoot(nested)) return nested;

  try {
    for (const entry of readdirSync(workspaceDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const candidate = join(workspaceDir, entry.name);
      if (isGitRoot(candidate)) return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

function findImageRoot(liveDir: string, workspaceDir?: string): string | null {
  const candidates = [resolve(liveDir, "../../..")];
  if (workspaceDir !== undefined) candidates.push(resolve(workspaceDir));
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "packages", "agent", "src"))) return candidate;
  }
  return null;
}

export async function buildDeployReport(input: DeployReportInput): Promise<DeployReport> {
  const historyLimit = input.historyLimit ?? 8;
  const auditPath = join(input.dataDir, "deploy-history.jsonl");
  const history = readAuditEvents(auditPath, historyLimit);
  const warnings: string[] = [];
  const imageRoot = findImageRoot(input.liveDir, input.workspaceDir);

  const packagesCompared =
    imageRoot === null
      ? []
      : DEPLOY_PACKAGES.filter(
          (pkg) =>
            existsSync(join(input.liveDir, "packages", pkg, "src")) &&
            existsSync(join(imageRoot, "packages", pkg, "src")),
        );
  const compared: string[] = [...packagesCompared];

  let slotVsImage: TreeDiff | null = null;
  if (imageRoot === null) {
    warnings.push(
      "Image template not found; skipped slot↔image drift check (expected a repo root above the slot dir).",
    );
  } else if (compared.length === 0) {
    warnings.push("No shared package source directories found; skipped slot↔image drift check.");
  } else {
    slotVsImage = mergeTreeDiffs(
      compared.map((pkg) =>
        prefixDiff(
          diffTrees(
            join(input.liveDir, "packages", pkg, "src"),
            join(imageRoot, "packages", pkg, "src"),
          ),
          `packages/${pkg}/src/`,
        ),
      ),
    );
  }

  let originMain: OriginRef = { ref: "origin/main", commit: null, error: "no repo root" };
  let imageVsOrigin: TreeDiff | null = null;
  if (imageRoot !== null) {
    // The image tree has no .git; borrow git metadata from the workspace clone when available.
    const gitRoot = findGitRoot(imageRoot, input.workspaceDir);
    if (gitRoot === null) {
      warnings.push(
        "No git metadata found (image tree and workspace clone); skipped image↔origin drift check.",
      );
    } else {
      originMain = await resolveOriginMain(gitRoot);
      if (originMain.commit !== null && compared.length > 0) {
        // #117: one `git diff` per package against a local ref, independent of each other. Run
        // together: the report is built while the owner waits on `/status`.
        const diffs = await Promise.all(
          compared.map((pkg) =>
            diffWorkingTreeVsGit({
              repoRoot: gitRoot,
              ref: originMain.commit as string,
              relPath: `packages/${pkg}/src`,
              workRoot: imageRoot,
            }),
          ),
        );
        imageVsOrigin = mergeTreeDiffs(diffs);
      }
      if (originMain.commit === null) {
        warnings.push(
          `Could not resolve origin/main (${originMain.error ?? "unknown"}); skipped image↔origin drift check.`,
        );
      }
    }
  }

  if (slotVsImage !== null && !slotVsImage.equal) {
    warnings.push(
      "Slot code differs from the image template — the image was rebuilt without resyncing slots.",
    );
  }
  if (imageVsOrigin !== null && !imageVsOrigin.equal) {
    warnings.push(
      "Image code differs from origin/main — a rebuild is pending (or the image is stale).",
    );
  }

  return {
    slot: input.slot,
    generation: input.generation,
    stagingDir: input.stagingDir,
    imageRoot,
    packagesCompared: compared,
    history,
    slotVsImage,
    imageVsOrigin,
    originMain,
    checkedAt: Date.now(),
    warnings,
  };
}

function shortSha(commit: string): string {
  return commit.slice(0, 7);
}

function formatDriftLine(label: string, diff: TreeDiff | null): string {
  if (diff === null) return `${label}: ⚠️ not checked`;
  if (diff.error !== undefined) return `${label}: ⚠️ ${diff.error}`;
  if (diff.equal) {
    return diff.truncated === true
      ? `${label}: ✅ identical (${String(diff.checked)} files · scan capped at ${String(MAX_FILES_PER_TREE)})`
      : `${label}: ✅ identical (${String(diff.checked)} files)`;
  }
  const samples = [...diff.modified, ...diff.onlyA, ...diff.onlyB].slice(0, 3);
  const suffix = samples.length > 0 ? ` — ${samples.join(", ")}` : "";
  const capped =
    diff.truncated === true ? ` · ⚠️ tree scan capped at ${String(MAX_FILES_PER_TREE)} files` : "";
  return `${label}: ❌ drift (${String(diff.modified.length)} modified, ${String(diff.onlyA.length)} missing, ${String(diff.onlyB.length)} extra)${suffix}${capped}`;
}

function formatTimestamp(iso: string, timeZone: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(parsed);
  } catch {
    return parsed.toISOString().slice(5, 16).replace("T", " ");
  }
}

export function formatDeployReport(
  report: DeployReport,
  options: { timeZone?: string } = {},
): string {
  const timeZone = options.timeZone ?? "UTC";
  const lines: string[] = [
    `Deploy report — slot ${report.slot} (gen ${String(report.generation)})`,
    report.imageRoot === null
      ? "Image template: ⚠️ not found"
      : `Image template: ${report.imageRoot} (${report.packagesCompared.join(", ") || "none"})`,
    report.originMain.commit === null
      ? `origin/main: ⚠️ unknown (${report.originMain.error ?? "unresolved"})`
      : `origin/main: ${shortSha(report.originMain.commit)}`,
    formatDriftLine("Slot vs image", report.slotVsImage),
    formatDriftLine("Image vs origin/main", report.imageVsOrigin),
  ];

  lines.push("", report.history.length === 0 ? "No deploy events recorded yet." : "Recent events:");
  for (const event of report.history) {
    const stamp = formatTimestamp(event.timestamp, timeZone);
    const slot = event.slot === undefined ? "" : ` [${event.slot}]`;
    lines.push(`  ${stamp} ${event.type}${slot} — ${event.summary}`);
  }

  if (report.warnings.length > 0) {
    // #121: every warning is a reason the report may be incomplete. Suppressing all but the
    // drift case made a skipped check look like a clean one.
    lines.push("", `⚠️ ${String(report.warnings.length)} warning(s):`);
    for (const warning of report.warnings) lines.push(`  • ${warning}`);
  }

  return lines.join("\n");
}
