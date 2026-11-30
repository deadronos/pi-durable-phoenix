import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { defineExtension, defineTool, hook, section, ToolTask } from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import {
  type DeployState,
  getIpcPaths,
  oppositeSlot,
  readJsonIfExists,
  type RestartFlagPayload,
  type SlotName,
  writeJsonAtomic,
} from "../ipc.ts";

const execFileAsync = promisify(execFile);

export interface PhoenixExtensionOptions {
  slot: SlotName;
  generation: number;
  liveDir: string;
  stagingDir: string;
  workspaceDir?: string;
  dataDir: string;
  onSwapRequested: (flag: RestartFlagPayload) => void;
}

interface CommandCheckResult {
  name: string;
  ok: boolean;
  output: string;
}

function isWithinDir(targetPath: string, rootDir: string): boolean {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = isAbsolute(targetPath)
    ? resolve(targetPath)
    : resolve(resolvedRoot, targetPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function runCheck(
  name: string,
  command: string,
  args: string[],
  cwd: string,
): Promise<CommandCheckResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      cwd,
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const combined = `${stdout}${stderr}`.trim();
    return { name, ok: true, output: combined || "OK" };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    const combined = `${err.stdout ?? ""}\n${err.stderr ?? ""}`.trim();
    return {
      name,
      ok: false,
      output: combined || err.message || "Command failed",
    };
  }
}

export async function runStagingPreflight(stagingDir: string): Promise<{
  ok: boolean;
  checks: CommandCheckResult[];
}> {
  const checks: CommandCheckResult[] = [];

  checks.push(
    await runCheck("tsc (TypeScript 7)", "pnpm", ["exec", "tsc", "--noEmit"], stagingDir),
  );
  checks.push(await runCheck("oxlint", "pnpm", ["exec", "oxlint", "src"], stagingDir));
  checks.push(await runCheck("oxfmt", "pnpm", ["exec", "oxfmt", "--check", "src"], stagingDir));

  return {
    ok: checks.every((check) => check.ok),
    checks,
  };
}

export function syncLiveToStaging(liveDir: string, stagingDir: string): { copied: string[] } {
  const resolvedLive = resolve(liveDir);
  const resolvedStaging = resolve(stagingDir);
  if (resolvedLive === resolvedStaging) {
    return { copied: [] };
  }

  mkdirSync(resolvedStaging, { recursive: true });
  const copied: string[] = [];

  const entriesToSync = ["src", "package.json", "tsconfig.json"];
  for (const entry of entriesToSync) {
    const from = join(resolvedLive, entry);
    const to = join(resolvedStaging, entry);
    if (!existsSync(from)) continue;
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true });
    copied.push(entry);
  }

  return { copied };
}

export function createPhoenixExtension(options: PhoenixExtensionOptions) {
  const ipc = getIpcPaths(options.dataDir);
  const targetSlot = oppositeSlot(options.slot);

  const phoenixStatus = defineTool({
    name: "phoenix_status",
    description:
      "Inspect the current pi-phoenix runtime: active slot, staging slot, deployment generation, and last known good slot.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      const deployState = readJsonIfExists<DeployState>(ipc.deployStatePath);
      const status = {
        activeSlot: options.slot,
        stagingSlot: targetSlot,
        generation: options.generation,
        liveDir: options.liveDir,
        stagingDir: options.stagingDir,
        stagingExists: existsSync(options.stagingDir),
        deployState: deployState ?? null,
      };
      return {
        output: [{ type: "text", text: JSON.stringify(status, null, 2) }],
      };
    },
  });

  const phoenixSyncStaging = defineTool({
    name: "phoenix_sync_staging",
    description:
      "Sync the currently running live slot source files into the inactive staging slot so you can safely edit them.",
    parameters: obj({}),
    execute: async () => {
      const result = syncLiveToStaging(options.liveDir, options.stagingDir);
      return {
        output: [
          {
            type: "text",
            text:
              result.copied.length === 0
                ? "Running in single-directory dev mode (liveDir === stagingDir); no sync needed."
                : `Synced ${result.copied.join(", ")} from ${options.slot} (${options.liveDir}) to ${targetSlot} (${options.stagingDir}).`,
          },
        ],
      };
    },
  });

  const phoenixPreflight = defineTool({
    name: "phoenix_preflight",
    description:
      "Run TypeScript 7 typechecking (tsc --noEmit), oxlint, and oxfmt --check on the staging slot before requesting a swap.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      const result = await runStagingPreflight(options.stagingDir);
      const summary = result.checks
        .map((c) => `[${c.ok ? "PASS" : "FAIL"}] ${c.name}\n${c.output}`)
        .join("\n\n");
      return {
        output: [{ type: "text", text: summary }],
        isError: !result.ok,
      };
    },
  });

  const phoenixRequestSwap = defineTool({
    name: "phoenix_request_swap",
    description:
      "Validate the staging slot and signal the Watchdog to atomically swap to it and restart. Never replays on resume.",
    parameters: obj({
      reason: str({ description: "Short human-readable summary of the change being deployed." }),
      skipPreflight: opt(
        bool({
          description: "Skip preflight checks (only for testing rollback recovery; default false).",
        }),
      ),
    }),
    execute: async (args) => {
      if (!args.skipPreflight) {
        const preflight = await runStagingPreflight(options.stagingDir);
        if (!preflight.ok) {
          const failures = preflight.checks
            .filter((c) => !c.ok)
            .map((c) => `[FAIL] ${c.name}\n${c.output}`)
            .join("\n\n");
          return {
            output: [
              {
                type: "text",
                text: `Swap aborted — staging preflight failed. Fix these issues and retry:\n\n${failures}`,
              },
            ],
            isError: true,
          };
        }
      }

      const flag: RestartFlagPayload = {
        targetSlot,
        reason: args.reason,
        requestedAt: Date.now(),
      };
      writeJsonAtomic(ipc.restartFlagPath, flag);
      options.onSwapRequested(flag);

      return {
        output: [
          {
            type: "text",
            text: `Swap requested to slot "${targetSlot}" (${args.reason}). Shutting down cleanly so Watchdog can activate the new slot.`,
          },
        ],
        control: { terminate: true },
      };
    },
  });

  return defineExtension({
    name: "phoenix-lifecycle",
    sections: [
      section("phoenix-runtime", () =>
        [
          "You are pi-phoenix, a self-modifying durable personal AI assistant.",
          `Active slot: ${options.slot} (generation ${options.generation})`,
          `Staging slot: ${targetSlot} at ${options.stagingDir}`,
          ...(options.workspaceDir !== undefined
            ? [`Persistent workspace: ${options.workspaceDir}`]
            : []),
          "",
          "Self-modification rules:",
          "1. Never modify the live slot directly; self-edits must target the staging slot.",
          "2. Before editing, call `phoenix_sync_staging` if the staging slot may be stale.",
          "3. Register new agent-authored extensions in `src/tools/custom/index.ts`.",
          "4. Run `phoenix_preflight` (TypeScript 7 + oxlint + oxfmt) and fix any errors.",
          "5. Call `phoenix_request_swap` with a concise reason to switch to the staging slot.",
          "6. If a swap fails at boot, the Watchdog rolls back automatically and provides the crash log so you can fix staging.",
          "7. In Docker, you have passwordless `sudo` inside the container; persist system package installs in `/app/runtime/data/init.sh` so they survive image rebuilds.",
        ].join("\n"),
      ),
    ],
    tools: [phoenixStatus, phoenixSyncStaging, phoenixPreflight, phoenixRequestSwap],
    hooks: [
      hook(ToolTask, {
        beforeTool: (call) => {
          if (call.name !== "write" && call.name !== "edit") {
            return undefined;
          }
          const rawPath = (call.arguments as { path?: unknown }).path;
          if (typeof rawPath !== "string") {
            return undefined;
          }
          const allowedDirs = [options.stagingDir];
          if (options.workspaceDir !== undefined) {
            allowedDirs.push(options.workspaceDir);
          }
          const resolvedInitScript = resolve(join(options.dataDir, "init.sh"));
          const resolvedTarget = isAbsolute(rawPath)
            ? resolve(rawPath)
            : resolve(options.stagingDir, rawPath);
          const isAllowed =
            resolvedTarget === resolvedInitScript ||
            allowedDirs.some((dir) => isWithinDir(rawPath, dir));
          if (!isAllowed) {
            return {
              block: `Writes are restricted to ${allowedDirs.join(" or ")} (plus ${resolvedInitScript}). Refused path: ${rawPath}`,
            };
          }
          return undefined;
        },
      }),
    ],
  });
}
