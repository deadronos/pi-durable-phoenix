import type { SlotTarget } from "./compose.ts";
import type { BrokerRebuildResult } from "./request.ts";

type HostApproval = { id: string; digest: string };

export interface BrokerCommandRunner {
  exec(cmd: string, args: string[], cwd: string): string;
  checkHealth(
    container: string,
    cwd: string,
    timeoutMs: number,
    target?: SlotTarget,
  ): Promise<boolean>;
}

export interface BrokerOptions {
  repoRoot: string;
  /** Bind-mounted request/result queue. Writable from inside the container. */
  brokerDir: string;
  /** Host-only state (cooldown history, deploy lock). */
  hostStateDir: string;
  composeFiles?: string[];
  containerName?: string;
  approval?: HostApproval;
  allowedRefs?: string[];
  maxAgeMs?: number;
  cooldownMs?: number;
  healthTimeoutMs?: number;
  now?: () => number;
  runner?: BrokerCommandRunner;
}

export type { BrokerRebuildResult };
