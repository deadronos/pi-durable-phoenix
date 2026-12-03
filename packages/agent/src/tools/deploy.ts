import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { defineTool } from "@earendil-works/pi-durable";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import {
  type DeployState,
  getIpcPaths,
  isValidGitRef,
  oppositeSlot,
  type PersonaManager,
  readJsonIfExists,
  type RestartFlagPayload,
  type SlotName,
  type WakeupNotice,
  writeJsonAtomic,
  writeRebuildRequest,
} from "@pi-phoenix/core";
import { buildDeployReport, DEPLOY_PACKAGES } from "../deploy-report.ts";

/**
 * Operations on the *deployed runtime*: what is running (`phoenix_status`), moving code between the
 * live and staging slots (`phoenix_sync_staging`, `phoenix_preflight`), and the two levers that
 * change what runs next (`phoenix_request_swap`, `phoenix_request_rebuild`) or after the next boot
 * (`phoenix_queue_wakeup`).
 *
 * Split out of `lifecycle.ts` for #122 criterion 3. `phoenix_queue_wakeup` lives here rather than
 * with the session tools because it is a *restart*-scoped lever like swap/rebuild — it queues work
 * for the boot those two cause — and because three of the four tools in
 * `DELEGATION_RESERVED_TOOLS` (which the composition root enforces) are defined in this module.
 */
export interface DeployToolOptions {
  slot: SlotName;
  generation: number;
  liveDir: string;
  stagingDir: string;
  workspaceDir?: string;
  brokerDir?: string;
  dataDir: string;
  personaManager: PersonaManager;
  /** Live hot-zone status, surfaced by `phoenix_status`. */
  hotZoneStatus?: () => unknown;
  onSwapRequested: (flag: RestartFlagPayload) => void;
}

const execFileAsync = promisify(execFile);

interface CommandCheckResult {
  name: string;
  ok: boolean;
  output: string;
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
  const isWorkspaceSlot = existsSync(join(stagingDir, "pnpm-workspace.yaml"));

  // #117: the three checks are independent processes; running them one after another made a
  // preflight cost the sum of three toolchain runs instead of the slowest one.
  const specs: Array<{ name: string; args: string[] }> = isWorkspaceSlot
    ? [
        { name: "tsc (TypeScript 7)", args: ["-r", "typecheck"] },
        { name: "oxlint", args: ["exec", "oxlint", "packages"] },
        { name: "oxfmt", args: ["exec", "oxfmt", "--check", "packages"] },
      ]
    : [
        { name: "tsc (TypeScript 7)", args: ["exec", "tsc", "--noEmit"] },
        { name: "oxlint", args: ["exec", "oxlint", "src"] },
        { name: "oxfmt", args: ["exec", "oxfmt", "--check", "src"] },
      ];

  const checks = await Promise.all(
    specs.map((spec) => runCheck(spec.name, "pnpm", spec.args, stagingDir)),
  );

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

  if (existsSync(join(resolvedLive, "packages"))) {
    for (const rootEntry of [
      "package.json",
      "pnpm-workspace.yaml",
      "tsconfig.base.json",
      ".oxlintrc.json",
      ".oxfmtrc.json",
    ]) {
      const from = join(resolvedLive, rootEntry);
      const to = join(resolvedStaging, rootEntry);
      if (!existsSync(from)) continue;
      cpSync(from, to);
      copied.push(rootEntry);
    }

    for (const pkg of DEPLOY_PACKAGES) {
      const srcPkg = join(resolvedLive, "packages", pkg);
      const dstPkg = join(resolvedStaging, "packages", pkg);
      if (!existsSync(srcPkg)) continue;
      mkdirSync(dstPkg, { recursive: true });
      for (const entry of ["src", "package.json", "tsconfig.json"]) {
        const from = join(srcPkg, entry);
        const to = join(dstPkg, entry);
        if (!existsSync(from)) continue;
        rmSync(to, { recursive: true, force: true });
        cpSync(from, to, { recursive: true });
        copied.push(`packages/${pkg}/${entry}`);
      }
    }
    return { copied };
  }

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

/** The deploy/ops tool set, in registration order. */
export function createDeployTools(options: DeployToolOptions) {
  const ipc = getIpcPaths(options.dataDir);
  const targetSlot = oppositeSlot(options.slot);
  const brokerDir = options.brokerDir ?? resolve(options.dataDir, "../broker");

  const phoenixStatus = defineTool({
    name: "phoenix_status",
    description:
      "Inspect the current pi-phoenix runtime: active slot, staging slot, deployment generation, last known good slot, and code drift between the live slot, the image template and origin/main.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      const deployState = readJsonIfExists<DeployState>(ipc.deployStatePath);
      const report = await buildDeployReport({
        dataDir: options.dataDir,
        slot: options.slot,
        generation: options.generation,
        liveDir: options.liveDir,
        stagingDir: options.stagingDir,
        ...(options.workspaceDir !== undefined ? { workspaceDir: options.workspaceDir } : {}),
        historyLimit: 3,
      });
      const status = {
        activeSlot: options.slot,
        stagingSlot: targetSlot,
        generation: options.generation,
        liveDir: options.liveDir,
        stagingDir: options.stagingDir,
        personasDir: options.personaManager.getPersonasDir(),
        personas: options.personaManager.listPersonas(),
        deployState: deployState ?? null,
        hotZone: options.hotZoneStatus?.() ?? null,
        deploy: {
          imageRoot: report.imageRoot,
          originMain: report.originMain.commit,
          slotVsImage: report.slotVsImage?.equal ?? null,
          imageVsOrigin: report.imageVsOrigin?.equal ?? null,
          warnings: report.warnings,
          recentEvents: report.history,
        },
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
      "Run TypeScript 7 typechecking (tsc --noEmit), oxlint, and oxfmt --check on the staging slot before requesting a swap. Covers packages/{core,memory,channel-telegram,agent}/src only — a slot contains no test directories and no packages/watchdog, so test-suite and watchdog type errors surface in CI, not here (#63).",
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

  const phoenixRequestRebuild = defineTool({
    name: "phoenix_request_rebuild",
    description:
      "Request a host-side Docker image rebuild and container redeploy from a pushed git ref/SHA (requires owner Telegram approval and separate host authorization). Use only for changes outside packages/agent (such as watchdog, Dockerfile, or deploy scripts).",
    parameters: obj({
      ref: str({
        description:
          'Allowlisted git ref or commit SHA on origin (e.g. "main" or a 40-char commit SHA).',
      }),
      reason: str({ description: "Concise explanation of why a container rebuild is needed." }),
      resyncSlots: opt(
        bool({
          description:
            "Stage and try an agent slot from the new image while preserving the previous slot (default true).",
        }),
      ),
    }),
    execute: async (args) => {
      const ref = args.ref.trim();
      if (!isValidGitRef(ref)) {
        return {
          output: [
            {
              type: "text",
              text: `Invalid git ref "${args.ref}". Must match ^[a-zA-Z0-9._/-]{1,80}$ without "..", leading "-", or ".lock".`,
            },
          ],
          isError: true,
        };
      }

      // One writer for the request file: /rebuild and phoenix_request_rebuild must produce the
      // same digest the host broker is asked to approve (#121).
      const { request, path: requestPath } = writeRebuildRequest(brokerDir, {
        ref,
        reason: args.reason.trim() || "Agent-requested container rebuild",
        resyncSlots: args.resyncSlots ?? true,
        slot: options.slot,
        generation: options.generation,
      });

      return {
        output: [
          {
            type: "text",
            text: `Rebuild request "${request.id}" queued at ${requestPath} (ref=${request.ref}, resyncSlots=${String(request.resyncSlots)}). The request stays pending until the owner authorizes it on the host. The broker then validates it, rebuilds, verifies agent readiness, and reports the result on boot.`,
          },
        ],
      };
    },
  });

  const phoenixQueueWakeup = defineTool({
    name: "phoenix_queue_wakeup",
    description:
      "Queue a turn to run automatically after the next restart/boot (survives Blue/Green swaps, self-restarts and container redeploys). Use it to finish work that a restart interrupts, e.g. verify a deploy you just requested. The queued prompt runs as the owner conversation once the watchdog reports healthy, then the queue file is deleted.",
    parameters: obj({
      prompt: str({
        description:
          "Self-contained instruction to run on boot. It will not see the current turn's context, so name files, SHAs and expectations explicitly.",
      }),
      reason: opt(str({ description: "Short label shown in the boot notification." })),
      delaySeconds: opt(
        int({
          description: "Optional delay after boot (0-3600) before the turn runs.",
          minimum: 0,
          maximum: 3600,
        }),
      ),
    }),
    execute: async (args) => {
      const promptText = args.prompt.trim();
      if (promptText === "") {
        return {
          output: [{ type: "text", text: "A non-empty prompt is required." }],
          isError: true,
        };
      }
      const notice: WakeupNotice = {
        prompt: promptText,
        requestedAt: Date.now(),
        requestedBy: `${options.slot}/gen${options.generation}`,
        ...(args.reason !== undefined && args.reason.trim() !== ""
          ? { reason: args.reason.trim() }
          : {}),
        ...(args.delaySeconds !== undefined && args.delaySeconds > 0
          ? { delaySeconds: args.delaySeconds }
          : {}),
      };
      writeJsonAtomic(ipc.wakeupNoticePath, notice);
      const delay =
        notice.delaySeconds !== undefined ? ` after ${String(notice.delaySeconds)}s` : " on boot";
      return {
        output: [
          {
            type: "text",
            text: `Wake-up queued at ${ipc.wakeupNoticePath}${delay}${notice.reason !== undefined ? ` (${notice.reason})` : ""}. It runs once the next boot reports healthy, then the file is deleted.`,
          },
        ],
      };
    },
  });

  return {
    phoenixStatus,
    phoenixSyncStaging,
    phoenixPreflight,
    phoenixRequestSwap,
    phoenixRequestRebuild,
    phoenixQueueWakeup,
  };
}
