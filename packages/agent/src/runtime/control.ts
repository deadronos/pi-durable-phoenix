import { resolve } from "node:path";
import type { AgentConfig, DeployReport, PhoenixConfigStore } from "@pi-phoenix/core";
import { writeRebuildRequest } from "@pi-phoenix/core";
import { buildDeployReport } from "../deploy-report.ts";
import type { PhoenixRuntime } from "../runtime.ts";

/**
 * The deploy/config control surface used by `/status` and `phoenix_status`: deploy drift, the
 * boot-time credential summary, and the host rebuild request (#122 criterion 3).
 *
 * `setOwnerNotifier` deliberately stays in the composition root: it writes the closure variable the
 * config-store rejection callback reads, so moving it would mean threading a shared ref for no gain.
 */
export function createControlApi(
  config: AgentConfig,
  configStore: PhoenixConfigStore,
): Pick<
  PhoenixRuntime,
  "configHealth" | "openCodeAuthSummary" | "deployReport" | "requestRebuild"
> {
  return {
    configHealth() {
      return configStore.health();
    },

    openCodeAuthSummary() {
      // Report what *this process* hydrated at boot, not what is on disk now: a key saved through
      // the dashboard only becomes effective after the restart it triggers (#131). The old `??`
      // re-resolved the stores, but hydration has already set OPENCODE_API_KEY, so the fallback
      // labelled a file key as `env` (#140 P2-5). No fallback beats a wrong answer.
      return config.openCodeAuth;
    },

    deployReport(): Promise<DeployReport> {
      return buildDeployReport({
        dataDir: config.dataDir,
        slot: config.slot,
        generation: config.generation,
        liveDir: config.liveDir,
        stagingDir: config.stagingDir,
        ...(config.workspaceDir !== undefined ? { workspaceDir: config.workspaceDir } : {}),
        historyLimit: 8,
      });
    },

    async requestRebuild(ref: string, reason?: string) {
      const queued = writeRebuildRequest(config.brokerDir ?? resolve(config.dataDir, "../broker"), {
        ref,
        reason,
        slot: config.slot,
        generation: config.generation,
      });
      return {
        id: queued.request.id,
        ref: queued.request.ref,
        digest: queued.digest,
        path: queued.path,
      };
    },
  };
}
