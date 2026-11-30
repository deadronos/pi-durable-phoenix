import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getWatchdogPaths,
  loadOrInitDeployState,
  type SlotName,
  slotDirFor,
  switchCurrentSymlink,
} from "./state.ts";

export interface BootstrapOptions {
  runtimeDir: string;
  repoRoot: string;
  installDeps?: boolean;
  forceResync?: boolean;
}

export const SLOT_SEEDED_MARKER = ".seeded";

const SLOT_PACKAGES = ["core", "channel-telegram", "agent"] as const;

const SLOT_WORKSPACE_YAML = `packages:
  - "packages/*"

allowBuilds:
  protobufjs: false
`;

export function isSlotSeeded(slotDir: string): boolean {
  if (existsSync(join(slotDir, SLOT_SEEDED_MARKER))) {
    return true;
  }
  // Backwards compatibility for pre-marker live slots that already finished seeding
  return (
    existsSync(join(slotDir, "packages", "agent", "src", "index.ts")) &&
    existsSync(join(slotDir, "packages", "agent", "node_modules"))
  );
}

function seedSlot(
  repoRoot: string,
  targetDir: string,
  options: { installDeps: boolean; forceResync: boolean },
): void {
  if (!options.forceResync && isSlotSeeded(targetDir)) {
    return;
  }

  const tmpDir = `${targetDir}.tmp-${process.pid}-${Date.now()}`;
  rmSync(tmpDir, { recursive: true, force: true });

  try {
    mkdirSync(join(tmpDir, "packages"), { recursive: true });
    writeFileSync(join(tmpDir, "pnpm-workspace.yaml"), SLOT_WORKSPACE_YAML, "utf8");

    for (const rootFile of ["tsconfig.base.json", ".oxlintrc.json", ".oxfmtrc.json"]) {
      const from = join(repoRoot, rootFile);
      const to = join(tmpDir, rootFile);
      if (existsSync(from)) {
        cpSync(from, to);
      }
    }

    for (const pkg of SLOT_PACKAGES) {
      const srcPkgDir = join(repoRoot, "packages", pkg);
      const dstPkgDir = join(tmpDir, "packages", pkg);
      if (!existsSync(srcPkgDir)) continue;
      mkdirSync(dstPkgDir, { recursive: true });

      for (const entry of ["src", "package.json", "tsconfig.json"]) {
        const from = join(srcPkgDir, entry);
        const to = join(dstPkgDir, entry);
        if (!existsSync(from)) continue;
        cpSync(from, to, { recursive: true });
      }
    }

    if (options.installDeps) {
      console.log(`[bootstrap] Installing workspace dependencies in ${targetDir}...`);
      execFileSync("pnpm", ["install"], {
        cwd: tmpDir,
        stdio: "inherit",
      });
    }

    writeFileSync(
      join(tmpDir, SLOT_SEEDED_MARKER),
      `${JSON.stringify({ seededAt: new Date().toISOString(), installDeps: options.installDeps })}\n`,
      "utf8",
    );

    // Atomically replace targetDir using a sibling backup swap
    const oldDir = `${targetDir}.old-${process.pid}-${Date.now()}`;
    const hadExisting = existsSync(targetDir);
    if (hadExisting) {
      renameSync(targetDir, oldDir);
    }
    try {
      renameSync(tmpDir, targetDir);
    } catch (swapErr) {
      if (hadExisting && existsSync(oldDir) && !existsSync(targetDir)) {
        renameSync(oldDir, targetDir);
      }
      throw swapErr;
    }
    if (hadExisting) {
      rmSync(oldDir, { recursive: true, force: true });
    }
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

export function bootstrapSlots(options: BootstrapOptions): void {
  const paths = getWatchdogPaths(options.runtimeDir);
  mkdirSync(paths.dataDir, { recursive: true });
  mkdirSync(paths.slotsDir, { recursive: true });

  const installDeps = options.installDeps ?? true;
  const forceResync = options.forceResync ?? false;

  const slots: SlotName[] = ["blue", "green"];
  for (const slot of slots) {
    seedSlot(options.repoRoot, slotDirFor(paths, slot), { installDeps, forceResync });
  }

  const state = loadOrInitDeployState(paths);
  switchCurrentSymlink(paths, state.activeSlot);
  console.log(
    `[bootstrap] Ready. Active slot: "${state.activeSlot}" (gen ${state.generation}) at ${paths.currentLink}`,
  );
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(thisDir, "../../..");
  const runtimeDir = resolve(process.env.PHOENIX_RUNTIME_DIR ?? join(repoRoot, "runtime"));
  const forceResync = process.argv.includes("--force");

  bootstrapSlots({ runtimeDir, repoRoot, installDeps: true, forceResync });
}
