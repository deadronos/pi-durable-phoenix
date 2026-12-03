import type { ConversationHandle, SubmissionDraft, Tx } from "@earendil-works/pi-durable";
import { withOriginMarker, type MessageOrigin } from "@pi-phoenix/core";
import { originEntry } from "../control-ui-provenance.ts";
import { SubagentReportsDoc, type SubagentReport } from "./state.ts";

/**
 * How much of a subagent's final answer reaches the parent.
 *
 * It was 800 characters, which is roughly one paragraph — smaller than the reports these sessions
 * actually produce (median 3-6k), so the parent regularly received a report cut mid-sentence with no
 * indication that anything was missing. Two fixes, both needed:
 *
 * - the bound is generous enough for a real report (~1k tokens, negligible against the prompt), and
 * - when a report *is* cut, the cut is **visible** and says where the rest is, because a silent
 *   truncation is indistinguishable from a session that stopped writing.
 */
export const SUBAGENT_REPORT_SUMMARY_CHARS = 4_000;

/** Bound a report summary, making the truncation explicit instead of silent. */
export function boundReportSummary(text: string): string {
  if (text.length <= SUBAGENT_REPORT_SUMMARY_CHARS) return text;
  const omitted = text.length - SUBAGENT_REPORT_SUMMARY_CHARS;
  return [
    text.slice(0, SUBAGENT_REPORT_SUMMARY_CHARS),
    `\n…[truncated: ${String(omitted)} of ${String(text.length)} chars omitted — ask this session for the rest ` +
      "with session_send, or read its conversation]",
  ].join("");
}

/**
 * Appended to every worker's task, so the limit is a **contract in the prompt** rather than a
 * surprise at delivery time. A session that is told to keep its reply short writes the report to a
 * file and names it; a session that finds out afterwards has already lost the text.
 */
export const SUBAGENT_REPLY_CONTRACT = [
  "",
  "",
  "---",
  `Delivery note: your final reply is delivered to the parent truncated to ${SUBAGENT_REPORT_SUMMARY_CHARS.toLocaleString("en-US")} characters. Put the full report in a file (for example \`/home/phoenix/workspace/reviews/<topic>.md\`) and reply with a short summary that names that file.`,
].join("\n");

export function reportSubmission(report: SubagentReport): SubmissionDraft {
  // Turn-limit reports keep their legacy stored status. Restart interruptions have their own status.
  const icon = report.continuable === true ? "⏸️" : report.status === "done" ? "🤖" : "⚠️";
  let verdict: string = report.status;
  if (report.continuable === true) {
    verdict = report.status === "interrupted" ? "interrupted (resumable)" : "paused (resumable)";
  }
  const origin: MessageOrigin = { source: "subagent", sessionKey: report.key };
  return {
    type: "input",
    // #76: the model must be able to tell a machine report from an owner turn.
    content: withOriginMarker(
      `${icon} Subagent ${report.key} ${verdict}:\n${report.summary}`,
      origin,
    ),
    requestId: `report:${report.id}`,
    entry: originEntry(origin),
    whenBusy: "followUp",
  };
}

export async function admitReport(
  tx: Tx,
  main: Pick<ConversationHandle, "admit"> | undefined,
  report: SubagentReport,
  now: number,
): Promise<void> {
  if (main !== undefined) {
    await main.admit(tx, reportSubmission(report));
    report.deliveredAt = now;
  }
  const reports = await tx.doc(SubagentReportsDoc);
  reports.reports[report.id] = report;
}

export function taskWithDeliveryContract(task: string): string {
  return task + SUBAGENT_REPLY_CONTRACT;
}
