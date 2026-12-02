import type { ApprovalManager } from "../approvals.ts";
import type { PhoenixRuntime } from "../runtime.ts";

/**
 * The approval surface: pending list, resolve and handler wiring, extracted verbatim from the
 * factory's returned object (#122 criterion 3).
 */
export function createApprovalsApi(
  approvalManager: ApprovalManager,
): Pick<PhoenixRuntime, "setApprovalHandler" | "resolveApproval" | "listPendingApprovals"> {
  return {
    setApprovalHandler(handler) {
      approvalManager.setHandler(handler);
    },

    resolveApproval(requestId, allow, decidedBy, reason) {
      return approvalManager.resolve(requestId, allow, decidedBy, reason);
    },

    listPendingApprovals() {
      return approvalManager.listPending();
    },
  };
}
