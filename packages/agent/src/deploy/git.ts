import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { scanFilesRecursive, sortStrings } from "./tree.ts";
import type { OriginRef, TreeDiff } from "./types.ts";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 4_000;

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
