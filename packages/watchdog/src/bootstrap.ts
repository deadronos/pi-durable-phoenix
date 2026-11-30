import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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

const SLOT_PACKAGES = ["core", "channel-telegram", "agent"] as const;

const SLOT_WORKSPACE_YAML = `packages:
  - "packages/*"

allowBuilds:
  protobufjs: false
`;

function seedSlot(
  repoRoot: string,
  targetDir: string,
  options: { installDeps: boolean; forceResync: boolean },
): void {
  mkdirSync(targetDir, { recursive: true });
  mkdirSync(join(targetDir, "packages"), { recursive: true });

  // Clean up legacy flat slot layout if upgrading from pre-M3
  if (options.forceResync && existsSync(join(targetDir, "src"))) {
    rmSync(join(targetDir, "src"), { recursive: true, force: true });
  }

  writeFileSync(join(targetDir, "pnpm-workspace.yaml"), SLOT_WORKSPACE_YAML, "utf8");

  for (const rootFile of ["tsconfig.base.json", ".oxlintrc.json", ".oxfmtrc.json"]) {
    const from = join(repoRoot, rootFile);
    const to = join(targetDir, rootFile);
    if (existsSync(from) && (!existsSync(to) || options.forceResync)) {
      cpSync(from, to);
    }
  }

  for (const pkg of SLOT_PACKAGES) {
    const srcPkgDir = join(repoRoot, "packages", pkg);
    const dstPkgDir = join(targetDir, "packages", pkg);
    if (!existsSync(srcPkgDir)) continue;
    mkdirSync(dstPkgDir, { recursive: true });

    for (const entry of ["src", "package.json", "tsconfig.json"]) {
      const from = join(srcPkgDir, entry);
      const to = join(dstPkgDir, entry);
      if (!existsSync(from)) continue;
      if (existsSync(to) && !options.forceResync) continue;
      rmSync(to, { recursive: true, force: true });
      cpSync(from, to, { recursive: true });
    }
  }

  const agentNodeModules = join(targetDir, "packages", "agent", "node_modules");
  if (options.installDeps && (!existsSync(agentNodeModules) || options.forceResync)) {
    console.log(`[bootstrap] Installing workspace dependencies in ${targetDir}...`);
    execFileSync("pnpm", ["install"], {
      cwd: targetDir,
      stdio: "inherit",
    });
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
