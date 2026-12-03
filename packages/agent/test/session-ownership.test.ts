import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as core from "@pi-phoenix/core";
import * as messagePolicy from "../src/sessions/message-policy.ts";
import * as state from "../src/sessions/state.ts";
import * as supervisorPolicy from "../src/sessions/supervisor-policy.ts";

/**
 * Ownership boundary for #211.
 *
 * Core keeps the narrow contract that the Telegram channel and the dashboard consume. The agent
 * owns the durable docs, the lease/retention decisions, the message guardrails and the supervisor
 * decision policy. This test fails if one of those drifts back into core or disappears from the
 * agent, which is the failure mode a "move files" refactor is most likely to hide.
 */
describe("session ownership boundary (#211)", () => {
  it("keeps durable docs and policy decisions out of core", () => {
    const coreExports = new Set(Object.keys(core));
    for (const name of [
      "SessionsDoc",
      "SessionLeaseDoc",
      "SubagentReportsDoc",
      "SessionMessagesDoc",
      "decideLease",
      "planSessionPrune",
      "DEFAULT_SESSION_RETENTION",
      "checkMessageGate",
      "resolveMessageTarget",
      "decideSupervisorAction",
      "taskMayResume",
      "nudgeText",
      "describeWedge",
      "formatIdleDuration",
    ]) {
      assert.equal(coreExports.has(name), false, `${name} belongs to the agent, not core`);
    }
  });

  it("keeps the channel and dashboard contract in core", () => {
    assert.equal(typeof core.DEFAULT_SESSION_SUPERVISOR, "object");
    assert.equal(typeof core.sessionIsWedged, "function");
    assert.equal(typeof core.formatSessionPrunePlan, "function");
    assert.equal(typeof core.resolveSessionSupervisorConfig, "function");
    assert.equal(typeof core.isActiveSessionState, "function");
    assert.equal(typeof core.sessionActivityAt, "function");
    assert.equal(typeof core.nextSessionKey, "function");
    assert.equal(core.MAIN_SESSION_KEY, "agent:main:main");
  });

  it("keeps the durable doc identities the persisted store already uses", () => {
    assert.equal(state.SessionsDoc.definition.kind, "phoenix.sessions");
    assert.equal(state.SessionsDoc.definition.version, 1);
    assert.equal(state.SubagentReportsDoc.definition.kind, "phoenix.subagent_reports");
    assert.equal(state.SubagentReportsDoc.definition.version, 1);
    assert.equal(state.SessionLeaseDoc.definition.kind, "phoenix.session_lease");
    assert.equal(state.SessionLeaseDoc.definition.version, 1);
    assert.equal(messagePolicy.SessionMessagesDoc.definition.kind, "phoenix.session_messages");
    assert.equal(messagePolicy.SessionMessagesDoc.definition.version, 1);
  });

  it("keeps the agent-owned operations next to their docs", () => {
    assert.equal(typeof state.decideLease, "function");
    assert.equal(typeof state.planSessionPrune, "function");
    assert.equal(typeof messagePolicy.checkMessageGate, "function");
    assert.equal(typeof messagePolicy.resolveMessageTarget, "function");
    assert.equal(typeof supervisorPolicy.decideSupervisorAction, "function");
    assert.equal(typeof supervisorPolicy.taskMayResume, "function");
    assert.equal(typeof supervisorPolicy.nudgeText, "function");
  });
});
