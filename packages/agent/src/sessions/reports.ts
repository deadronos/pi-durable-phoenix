import type { ConversationHandle, SubmissionDraft, Tx } from "@earendil-works/pi-durable";
import { withOriginMarker, type MessageOrigin } from "@pi-phoenix/core";
import { originEntry } from "../control-ui-provenance.ts";
import { SubagentReportsDoc, type SubagentReport } from "./state.ts";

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
