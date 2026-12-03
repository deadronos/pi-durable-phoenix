import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type DeployState,
  getWatchdogPaths,
  loadOrInitDeployState,
  oppositeSlot,
  readJsonIfExists,
  removeFileIfExists,
  type SlotName,
  slotDirFor,
  switchCurrentSymlink,
  writeJsonAtomic,
} from "./state.ts";

export interface BootstrapOptions {
  runtimeDir: string;
  repoRoot: string;
  installDeps?: boolean;
  forceResync?: boolean;
}

export const SLOT_SEEDED_MARKER = ".seeded";

const SLOT_PACKAGES = ["core", "backups", "memory", "channel-telegram", "agent"] as const;
const SLOT_TOOLCHAIN_PACKAGES = ["@types/node", "oxfmt", "oxlint", "typescript"] as const;

const SLOT_WORKSPACE_YAML = `packages:
  - "packages/*"

allowBuilds:
  protobufjs: false
`;

function buildSlotPackageJson(repoRoot: string): string {
  const devDependencies: Record<string, string> = {};
  const repoPkgPath = join(repoRoot, "package.json");
  if (existsSync(repoPkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(repoPkgPath, "utf8")) as {
        devDependencies?: Record<string, string>;
      };
      for (const pkg of SLOT_TOOLCHAIN_PACKAGES) {
        const version = parsed.devDependencies?.[pkg];
        if (typeof version === "string" && version.length > 0) {
          devDependencies[pkg] = version;
        }
      }
    } catch {
      // Fall back to empty devDependencies if repo package.json is unreadable
    }
  }

  return `${JSON.stringify(
    {
      name: "pi-phoenix-slot",
      version: "0.1.0",
      private: true,
      type: "module",
      scripts: {
        "docs:check": "node scripts/check-agent-docs.ts",
      },
      devDependencies,
    },
    null,
    2,
  )}\n`;
}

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
    writeFileSync(join(tmpDir, "package.json"), buildSlotPackageJson(repoRoot), "utf8");

    // AGENTS.md is the entry point of the progressive-disclosure docs; docs/ and scripts/
    // travel with it so its links resolve and `pnpm docs:check` runs inside the slot.
    for (const rootFile of ["tsconfig.base.json", ".oxlintrc.json", ".oxfmtrc.json", "AGENTS.md"]) {
      const from = join(repoRoot, rootFile);
      const to = join(tmpDir, rootFile);
      if (existsSync(from)) {
        cpSync(from, to);
      }
    }

    for (const dir of ["docs", "scripts"]) {
      const from = join(repoRoot, dir);
      const to = join(tmpDir, dir);
      if (existsSync(from)) {
        cpSync(from, to, { recursive: true });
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
      const installEnv: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_ENV: "development",
      };
      delete installEnv.npm_config_production;
      execFileSync("pnpm", ["install", "--prefer-offline"], {
        cwd: tmpDir,
        stdio: "inherit",
        env: installEnv,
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

// The broker runs both commands with the Watchdog stopped.
export function stageCandidate(options: BootstrapOptions): { slot: SlotName; previous: SlotName } {
  const paths = getWatchdogPaths(options.runtimeDir);
  const initialized = existsSync(paths.deployStatePath);
  const state = readJsonIfExists<DeployState>(paths.deployStatePath);
  if (initialized && (!state || !isSlotSeeded(slotDirFor(paths, state.lastKnownGoodSlot)))) {
    throw new Error("The previous deploy state or last-known-good slot is missing.");
  }
  const previous = state?.lastKnownGoodSlot ?? "blue";
  const slot = oppositeSlot(previous);
  const installDeps = options.installDeps ?? true;
  seedSlot(options.repoRoot, slotDirFor(paths, previous), { installDeps, forceResync: false });
  seedSlot(options.repoRoot, slotDirFor(paths, slot), { installDeps, forceResync: true });
  return { slot, previous };
}

export function activateSlot(
  runtimeDir: string,
  slot: SlotName,
  restoring = false,
): { slot: SlotName; generation: number } {
  const paths = getWatchdogPaths(runtimeDir);
  if (!isSlotSeeded(slotDirFor(paths, slot))) {
    throw new Error(`Cannot activate unseeded slot "${slot}".`);
  }
  const state = loadOrInitDeployState(paths);
  const generation = state.generation + 1;
  writeJsonAtomic(paths.deployStatePath, {
    ...state,
    activeSlot: slot,
    lastKnownGoodSlot: restoring ? slot : state.lastKnownGoodSlot,
    generation,
    updatedAt: Date.now(),
  });
  removeFileIfExists(paths.restartFlagPath);
  removeFileIfExists(paths.swapSuccessNoticePath);
  switchCurrentSymlink(paths, slot);
  return { slot, generation };
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(thisDir, "../../..");
  const runtimeDir = resolve(process.env.PHOENIX_RUNTIME_DIR ?? join(repoRoot, "runtime"));
  const forceResync = process.argv.includes("--force");

  const action = process.argv[2];
  if (action === "--stage-candidate") {
    console.log(`PHOENIX_SLOT_RESULT=${JSON.stringify(stageCandidate({ runtimeDir, repoRoot }))}`);
  } else if (action === "--activate-slot" || action === "--restore-slot") {
    const slot = process.argv[3];
    if (slot !== "blue" && slot !== "green") throw new Error("Expected blue or green.");
    const result = activateSlot(runtimeDir, slot, action === "--restore-slot");
    console.log(`PHOENIX_SLOT_RESULT=${JSON.stringify(result)}`);
  } else {
    bootstrapSlots({ runtimeDir, repoRoot, installDeps: true, forceResync });
  }
}
