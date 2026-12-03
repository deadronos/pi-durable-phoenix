import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Builds a slot-shaped workspace for tests (#63).
 *
 * This deliberately duplicates the layout from `packages/watchdog/src/bootstrap.ts` instead of
 * importing it. Two constraints make sharing impossible:
 *
 * - a slot contains only `packages/{core,backups,memory,channel-telegram,agent}`, so a test that imports the
 *   watchdog compiles in CI but breaks `pnpm -r typecheck` inside a slot — exactly the bug #63
 *   reported;
 * - the watchdog depends on nothing but node builtins, because it has to boot when the agent code
 *   or the workspace is broken. It must not start importing shared packages to please a test.
 *
 * Drift is therefore caught the honest way: `preflight.test.ts` runs the real preflight against
 * this fixture, so if the slot layout changes and this copy is not updated, that test fails.
 */

const SLOT_PACKAGES = ["core", "backups", "memory", "channel-telegram", "agent"] as const;
const SLOT_ROOT_FILES = ["tsconfig.base.json", ".oxlintrc.json", ".oxfmtrc.json", "AGENTS.md"];
const SLOT_TOOLCHAIN_PACKAGES = ["@types/node", "oxfmt", "oxlint", "typescript"] as const;

export function createSlotFixture(repoRoot: string, targetDir: string): void {
  mkdirSync(join(targetDir, "packages"), { recursive: true });
  writeFileSync(
    join(targetDir, "pnpm-workspace.yaml"),
    'packages:\n  - "packages/*"\n\nallowBuilds:\n  protobufjs: false\n',
    "utf8",
  );
  writeFileSync(join(targetDir, "package.json"), buildFixturePackageJson(repoRoot), "utf8");

  for (const file of SLOT_ROOT_FILES) {
    const from = join(repoRoot, file);
    if (existsSync(from)) cpSync(from, join(targetDir, file));
  }
  for (const dir of ["docs", "scripts"]) {
    const from = join(repoRoot, dir);
    if (existsSync(from)) cpSync(from, join(targetDir, dir), { recursive: true });
  }

  for (const pkg of SLOT_PACKAGES) {
    const srcPkgDir = join(repoRoot, "packages", pkg);
    if (!existsSync(srcPkgDir)) continue;
    const dstPkgDir = join(targetDir, "packages", pkg);
    mkdirSync(dstPkgDir, { recursive: true });
    for (const entry of ["src", "package.json", "tsconfig.json"]) {
      const from = join(srcPkgDir, entry);
      if (existsSync(from)) cpSync(from, join(dstPkgDir, entry), { recursive: true });
    }
  }

  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "development" };
  delete env.npm_config_production;
  execFileSync("pnpm", ["install", "--prefer-offline"], {
    cwd: targetDir,
    stdio: "inherit",
    env,
  });
  writeFileSync(
    join(targetDir, ".seeded"),
    `${JSON.stringify({ seededAt: new Date().toISOString() })}\n`,
  );
}

function buildFixturePackageJson(repoRoot: string): string {
  const devDependencies: Record<string, string> = {};
  const repoPkgPath = join(repoRoot, "package.json");
  if (existsSync(repoPkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(repoPkgPath, "utf8")) as {
        devDependencies?: Record<string, string>;
      };
      for (const pkg of SLOT_TOOLCHAIN_PACKAGES) {
        const version = parsed.devDependencies?.[pkg];
        if (typeof version === "string" && version !== "") devDependencies[pkg] = version;
      }
    } catch {
      // Fall back to no devDependencies; the fixture install then fails loudly.
    }
  }
  return `${JSON.stringify(
    {
      name: "pi-phoenix-slot",
      version: "0.1.0",
      private: true,
      type: "module",
      scripts: { "docs:check": "node scripts/check-agent-docs.ts" },
      devDependencies,
    },
    null,
    2,
  )}\n`;
}
