import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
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
  templateAgentDir: string;
  installDeps?: boolean;
  forceResync?: boolean;
}

function seedSlot(
  templateAgentDir: string,
  targetDir: string,
  options: { installDeps: boolean; forceResync: boolean },
): void {
  mkdirSync(targetDir, { recursive: true });
  const entries = ["src", "package.json", "tsconfig.json"];

  for (const entry of entries) {
    const from = join(templateAgentDir, entry);
    const to = join(targetDir, entry);
    if (!existsSync(from)) continue;
    if (existsSync(to) && !options.forceResync) continue;
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true });
  }

  if (options.installDeps && !existsSync(join(targetDir, "node_modules"))) {
    console.log(`[bootstrap] Installing dependencies in ${targetDir}...`);
    execFileSync(
      "pnpm",
      ["install", "--ignore-workspace", "--config.allow-builds.protobufjs=false"],
      {
        cwd: targetDir,
        stdio: "inherit",
      },
    );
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
    seedSlot(options.templateAgentDir, slotDirFor(paths, slot), { installDeps, forceResync });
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
  const templateAgentDir = resolve(join(repoRoot, "packages/agent"));
  const forceResync = process.argv.includes("--force");

  bootstrapSlots({ runtimeDir, templateAgentDir, installDeps: true, forceResync });
}
