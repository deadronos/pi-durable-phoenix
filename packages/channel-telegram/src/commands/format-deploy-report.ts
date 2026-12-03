import { MAX_FILES_PER_TREE } from "@pi-phoenix/core";
import type { DeployReport, TreeDiff } from "@pi-phoenix/core";

function shortSha(commit: string): string {
  return commit.slice(0, 7);
}

function formatDriftLine(label: string, diff: TreeDiff | null): string {
  if (diff === null) return `${label}: ⚠️ not checked`;
  if (diff.error !== undefined) return `${label}: ⚠️ ${diff.error}`;
  if (diff.equal) {
    return diff.truncated === true
      ? `${label}: ✅ identical (${String(diff.checked)} files · scan capped at ${String(MAX_FILES_PER_TREE)})`
      : `${label}: ✅ identical (${String(diff.checked)} files)`;
  }
  const samples = [...diff.modified, ...diff.onlyA, ...diff.onlyB].slice(0, 3);
  const suffix = samples.length > 0 ? ` — ${samples.join(", ")}` : "";
  const capped =
    diff.truncated === true ? ` · ⚠️ tree scan capped at ${String(MAX_FILES_PER_TREE)} files` : "";
  return `${label}: ❌ drift (${String(diff.modified.length)} modified, ${String(diff.onlyA.length)} missing, ${String(diff.onlyB.length)} extra)${suffix}${capped}`;
}

function formatTimestamp(iso: string, timeZone: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(parsed);
  } catch {
    return parsed.toISOString().slice(5, 16).replace("T", " ");
  }
}

export function formatDeployReport(
  report: DeployReport,
  options: { timeZone?: string } = {},
): string {
  const timeZone = options.timeZone ?? "UTC";
  const lines: string[] = [
    `Deploy report — slot ${report.slot} (gen ${String(report.generation)})`,
    report.imageRoot === null
      ? "Image template: ⚠️ not found"
      : `Image template: ${report.imageRoot} (${report.packagesCompared.join(", ") || "none"})`,
    report.originMain.commit === null
      ? `origin/main: ⚠️ unknown (${report.originMain.error ?? "unresolved"})`
      : `origin/main: ${shortSha(report.originMain.commit)}`,
    formatDriftLine("Slot vs image", report.slotVsImage),
    formatDriftLine("Image vs origin/main", report.imageVsOrigin),
  ];

  lines.push("", report.history.length === 0 ? "No deploy events recorded yet." : "Recent events:");
  for (const event of report.history) {
    const stamp = formatTimestamp(event.timestamp, timeZone);
    const slot = event.slot === undefined ? "" : ` [${event.slot}]`;
    lines.push(`  ${stamp} ${event.type}${slot} — ${event.summary}`);
  }

  if (report.warnings.length > 0) {
    // #121: every warning is a reason the report may be incomplete. Suppressing all but the
    // drift case made a skipped check look like a clean one.
    lines.push("", `⚠️ ${String(report.warnings.length)} warning(s):`);
    for (const warning of report.warnings) lines.push(`  • ${warning}`);
  }

  return lines.join("\n");
}
