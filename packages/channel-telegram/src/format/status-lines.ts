import {
  describeOpenCodeAuth,
  describeThinking,
  describeToolExposure,
  oppositeSlot,
  type OpenCodeAuthSummary,
  type ThinkingResolution,
  type ToolExposure,
} from "@pi-phoenix/core";

/**
 * The facts `/start` and `/status` both render (#121). One definition keeps the two commands, the
 * `setMyCommands` menu and README.md from drifting apart again.
 */
export interface StatusSnapshot {
  slot: "blue" | "green";
  generation: number;
  owner: boolean;
  pid?: number;
  stagingDir?: string;
  model: string;
  compaction?: string;
  configHealth?: {
    ok: boolean;
    errors: string[];
    effective: "file" | "defaults" | "previous";
  };
  hotZone?: { installed: string[]; errors: string[] };
  /** Which credential store the running process hydrated (#131), fingerprints only. */
  providerAuth?: OpenCodeAuthSummary;
  toolExposure?: ToolExposure & { codemode: boolean };
  thinking?: ThinkingResolution;
  toolUsage?: string | null;
  decisionModel?: string;
  interruptedSessions?: number;
  backups?: { enabled: boolean; sets: number; newestAt: string | null; ageHours: number | null };
}

export function formatStatusLines(input: StatusSnapshot): string[] {
  const lines = [`Slot: ${input.slot} (gen ${String(input.generation)})`];
  if (input.owner) {
    if (input.stagingDir !== undefined) {
      lines.push(`Staging: ${oppositeSlot(input.slot)} (${input.stagingDir})`);
    }
    if (input.pid !== undefined) lines.push(`PID: ${String(input.pid)}`);
    if (input.decisionModel !== undefined) lines.push(`Decision model: ${input.decisionModel}`);
    if (input.hotZone !== undefined) {
      const errors =
        input.hotZone.errors.length > 0 ? `, ${String(input.hotZone.errors.length)} error(s)` : "";
      lines.push(`Hot zone: ${String(input.hotZone.installed.length)} module(s)${errors}`);
    }
  }
  lines.push(`Model: ${input.model}`);
  // #131: "pi says ready, Phoenix says not configured" was invisible. Name the winning store —
  // or say plainly that there is none, and list what was checked.
  if (input.providerAuth !== undefined) {
    lines.push(describeOpenCodeAuth(input.providerAuth));
    // #140 P2-3: the disagreement and env-precedence warnings were printed only when nothing was
    // configured — i.e. never in the one state where two surfaces disagree. The two the line above
    // already states (no key, pi fallback) are skipped so nothing appears twice (#140 P2-7).
    for (const warning of input.providerAuth.warningDetails) {
      if (warning.code === "unconfigured" || warning.code === "pi-fallback") continue;
      lines.push(`  ⚠️ ${warning.message}`);
    }
  }
  // The cap that decides when context is summarised is worth seeing (#104).
  if (input.compaction !== undefined) lines.push(`Compaction: ${input.compaction}`);
  // A rejected config used to be a console.warn nobody reads (#57 follow-up).
  if (input.configHealth !== undefined && !input.configHealth.ok) {
    const where =
      input.configHealth.effective === "defaults"
        ? "running on built-in defaults"
        : "keeping last valid values";
    lines.push(`Config: ⚠️ INVALID (${where})`);
    for (const error of input.configHealth.errors.slice(0, 3)) lines.push(`  • ${error}`);
  }
  if (input.toolExposure !== undefined) {
    lines.push(
      `Tools: ${describeToolExposure(input.toolExposure)} · code mode ${input.toolExposure.codemode ? "on" : "off"}`,
    );
  }
  if (input.thinking !== undefined) lines.push(`Thinking: ${describeThinking(input.thinking)}`);
  if (input.toolUsage !== undefined && input.toolUsage !== null) lines.push(input.toolUsage);
  // Backups used to fail silently (#57): make staleness visible where the owner already looks.
  if (input.owner && input.backups !== undefined) {
    if (!input.backups.enabled) {
      lines.push("Backups: disabled in phoenix.config.json");
    } else if (input.backups.newestAt === null) {
      lines.push("Backups: none yet (scheduled backup has not run)");
    } else {
      lines.push(
        `Backups: ${String(input.backups.sets)} set(s), newest ${String(input.backups.ageHours)}h ago`,
      );
    }
  }
  if (input.owner && (input.interruptedSessions ?? 0) > 0) {
    lines.push(
      `Interrupted sessions: ${String(input.interruptedSessions)} resumable via /agents and /resume`,
    );
  }
  return lines;
}
