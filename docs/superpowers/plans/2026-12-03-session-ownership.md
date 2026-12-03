# Session & Delegation Ownership (#211) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move session durable docs, messaging policy, and supervision policy next to the agent operations that own them, while keeping a narrow shared contract for the Telegram channel and dashboard.

**Architecture:** `@pi-phoenix/core` keeps only the shared session contract: identity/types, pure state helpers, prune-plan formatting, supervisor config/defaults, and the `sessionIsWedged` display predicate. `@pi-phoenix/agent` owns `SessionsDoc`, `SessionLeaseDoc`, `SubagentReportsDoc`, `SessionMessagesDoc`, the lease/retention decisions, the inter-session message guardrails, and the supervisor decision policy.

**Tech Stack:** TypeScript 7, Node's type stripping, `node --test`, Pi Durable `defineDoc`.

**Spec:** GitHub issue #211.

## Global Constraints

- Preserve session/task identities, transaction boundaries, lease handling, delegated-run recovery, and owner reports.
- Do not change durable doc `kind`/`version`/`scope`/`checkpointWhen` values.
- Keep `packages/watchdog` importing only `packages/core/src/node.ts`; core session types stay type-only where the watchdog touches them.
- Keep docs in lockstep and run `pnpm check`, `pnpm docs:check`, and the relevant tests.

## Review Focus

- A restart must still find existing rows and in-flight tool counters: `SessionsDoc` keeps the same durable kind and the boot repair still normalises phases.
- Telegram must keep rendering `wedged` and prune plans without importing agent code.
- Watchdog must still boot with agent dependencies broken.
- Message/supervisor refusals must keep their exact wording and thresholds.

---

### Task 1: Split the shared core session contract

**Files:**

- Create: `packages/core/src/session-contract.ts`
- Delete: `packages/core/src/sessions.ts`
- Modify: `packages/core/src/control-ui.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/session-contract.test.ts` (renamed from `sessions.test.ts`)

- [ ] Move constants, types, key helpers, state helpers, `normalizeSessionPhase(s)`, `summarizeSession`, `isDelegatedWorkerConversation`, `sessionIsContinuable`, `SessionPrunePlan`, and `formatSessionPrunePlan` into `session-contract.ts`.
- [ ] Remove `SessionsDoc`, `SessionLeaseDoc`, `SubagentReportsDoc`, `decideLease`, `planSessionPrune`, retention config/default, and report/lease types from core.
- [ ] Update `control-ui.ts` to import types from `./session-contract.ts`.
- [ ] Keep the core test's key/phase/identity cases; move lease/retention cases to the agent test in Task 4.

### Task 2: Slim supervisor policy and move decisions to the agent

**Files:**

- Modify: `packages/core/src/session-supervisor.ts`
- Create: `packages/agent/src/sessions/supervisor-policy.ts`
- Modify: `packages/agent/src/sessions/supervisor.ts`
- Modify: `packages/agent/src/sessions/steering.ts`
- Test: `packages/core/test/session-supervisor.test.ts` (config + wedged only)
- Test: `packages/agent/test/session-supervisor-policy.test.ts` (decision policy)

- [ ] Core keeps `SessionSupervisorConfig`, defaults, input/resolve, `WedgeView`, and `sessionIsWedged`.
- [ ] Agent owns `SupervisorInaction`, `SupervisorAction`, `SupervisorCandidate`, `decideSupervisorAction`, `describeWedge`, `formatIdleDuration`, `DurableTaskStatus`, `taskMayResume`, and `nudgeText`.
- [ ] Preserve thresholds, refusal reasons, and `taskMayResume` semantics.

### Task 3: Move inter-session messaging policy to the agent

**Files:**

- Create: `packages/agent/src/sessions/message-policy.ts`
- Delete: `packages/core/src/session-messages.ts`
- Modify: `packages/agent/src/sessions/messaging.ts`
- Modify: `packages/agent/src/tools/messaging.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/agent/test/session-message-policy.test.ts` (moved from core)

- [ ] Move `SessionMessagesDoc` and every guardrail/address/inbox helper verbatim.
- [ ] Keep `SessionMessagesDoc` kind `phoenix.session_messages`, version 1, session scope, never checkpointed.
- [ ] Update the tool and manager to import the doc and helpers locally.

### Task 4: Move durable session docs, lease, retention, and reports to the agent

**Files:**

- Create: `packages/agent/src/sessions/state.ts`
- Modify: every agent file that imports the moved names from `@pi-phoenix/core`
- Test: `packages/agent/test/session-state.test.ts` (lease/retention moved from core)
- Test: update agent fixtures/tests that import docs

- [ ] `state.ts` owns `SessionsDoc`, `SubagentReportsDoc`, `SessionLeaseDoc`, `SubagentReport`, `SubagentReportStatus`, `SessionLease`, `LeaseResult`, `decideLease`, `SessionRetentionConfig`, `DEFAULT_SESSION_RETENTION`, and `planSessionPrune`.
- [ ] Keep every doc definition byte-for-byte equivalent.
- [ ] Update `runtime.ts`, `runtime/*`, `control-ui-*`, `budget/guard.ts`, `tools/*`, and `sessions/*` imports.

### Task 5: Pin the ownership boundary and verify restart behavior

**Files:**

- Create: `packages/agent/test/session-ownership.test.ts`
- Run existing restart/recovery tests

- [ ] Assert core still exports the channel/dashboard contract and no longer exports the durable docs or decision policies.
- [ ] Assert the agent modules export the docs and policies.
- [ ] Run the existing session activity, continuation, supervisor, and crash-fixture tests that cover restart recovery and in-flight work.

### Task 6: Document ownership and verify

**Files:**

- Modify: `docs/agents/architecture.md`
- Modify: `docs/agents/sessions.md`
- Modify: `docs/REFACTOR-CANDIDATES.md` if the boundary table needs the new owner

- [ ] Document core's shared contract vs. agent's durable docs/policy.
- [ ] Run `pnpm check`, `pnpm docs:check`, and `pnpm test`.
