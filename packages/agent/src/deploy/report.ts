import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { readAuditEvents } from "@pi-phoenix/core";
import { diffWorkingTreeVsGit, resolveOriginMain } from "./git.ts";
import {
  DEPLOY_PACKAGES,
  type DeployReport,
  type DeployReportInput,
  type OriginRef,
  type TreeDiff,
} from "./types.ts";
import { diffTrees, mergeTreeDiffs, prefixDiff } from "./tree.ts";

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
