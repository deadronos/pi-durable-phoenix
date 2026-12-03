import type { AuditEvent } from "../audit.ts";
import type { SlotName } from "../ipc.ts";

export const DEPLOY_PACKAGES = ["core", "backups", "memory", "channel-telegram", "agent"] as const;

export const MAX_FILES_PER_TREE = 4_000;

export interface TreeDiff {
  equal: boolean;
  checked: number;
  modified: string[];
  onlyA: string[];
  onlyB: string[];
  error?: string;
  /** The walk stopped at MAX_FILES_PER_TREE, so `equal` may be optimistic (#121). */
  truncated?: boolean;
}

export interface OriginRef {
  ref: string;
  commit: string | null;
  error?: string;
}

export interface DeployReportInput {
  dataDir: string;
  slot: SlotName;
  generation: number;
  liveDir: string;
  stagingDir: string;
  workspaceDir?: string;
  historyLimit?: number;
  timeZone?: string;
}

export interface DeployReport {
  slot: SlotName;
  generation: number;
  stagingDir: string;
  imageRoot: string | null;
  packagesCompared: string[];
  history: AuditEvent[];
  slotVsImage: TreeDiff | null;
  imageVsOrigin: TreeDiff | null;
  originMain: OriginRef;
  checkedAt: number;
  warnings: string[];
}
