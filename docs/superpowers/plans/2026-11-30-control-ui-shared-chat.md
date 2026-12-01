# Phoenix Shared Chat Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add durable browser chat to the control UI, default it to Shared Main, mirror owner Telegram inputs and final outputs, and retain independent Phoenix chat sessions.

**Architecture:** Extend the completed loopback control adapter with explicit mutation routes. A
durable Pi Durable task admits browser prompts into existing conversations and resumes after
`SubmissionSettled`; transport mirroring reuses the Telegram delivery queue and core redaction
helpers.

**Tech Stack:** TypeScript 7, Node built-ins, Pi Durable conversation admission, Telegram durable delivery queue, SSE, node:test.

**Spec:** `docs/superpowers/specs/2026-11-30-control-ui-design.md`

## Global Constraints

- Shared Main uses `ROOT_CONVERSATION_ID` / `agent:main:main` by default.
- Independent browser chats use Phoenix conversations and `SessionsDoc`; no browser-owned transcript
  store is allowed.
- A normal send to a busy conversation uses `whenBusy: "followUp"`; steer is explicit.
- Browser-origin input and final output mirror to the authenticated owner Telegram chat only.
- Telegram-origin inputs are not echoed back to Telegram as duplicates; the web projection observes
  their existing shared-conversation entries.
- Web and Telegram output passes through `redactText` before transport.
- Stable request IDs and entry IDs deduplicate every mirrored message and reconnect.
- No model-generated session-title call; derive a deterministic title from the first prompt.
- Run `pnpm check`, `pnpm test`, and `pnpm docs:check`.

## Review Focus

- Two simultaneous sends from Web and Telegram: order remains Pi Durable admission order and both
  UIs show the same transcript. Pin with a shared-conversation integration test.
- Browser reconnect/retry after a successful admission: the same request ID cannot create a second
  turn. Pin with adapter idempotency tests.
- Telegram mirror failure: the durable browser turn still settles, and the existing delivery queue
  retries separately. Pin with mirror callback/queue tests.
- Approval or stop while a task crosses a slot restart: actions resolve only against the existing
  conversation and request identity. Pin with adapter lifecycle/action tests.
- Secret in a prompt, tool card, or final answer: neither web JSON nor Telegram mirror exposes it.
  Pin with redaction tests.

---

## File Structure

- `packages/core/src/control-ui.ts`: mutation request/result types.
- `packages/agent/src/control-ui-chat-task.ts`: durable web admission and settled-output task.
- `packages/core/src/sessions.ts`: add `SessionKind` value `chat` and deterministic title helper.
- `packages/agent/src/sessions.ts`: create and address independent chat sessions.
- `packages/agent/src/control-ui-adapter.ts`: prompt/action endpoints and SSE mutation completion.
- `packages/agent/src/control-ui-projection.ts`: channel provenance in transcript projections.
- `packages/agent/src/runtime.ts`: expose owner-scoped create/prompt/abort/compact operations.
- `packages/channel-telegram/src/telegram.ts`: stable mirrored-message helper.
- `packages/channel-telegram/test/delivery.test.ts`: mirror dedup/redaction assertions.
- `packages/agent/src/index.ts`: wire Telegram mirror callbacks into the adapter.
- `packages/watchdog/src/dashboard-ui-client.ts`: shared chat, independent sessions, composer,
  pending/stream state, and explicit actions.
- `packages/watchdog/src/dashboard-ui-shell.ts`: Chat route and capability-aware controls.
- `packages/agent/test/control-ui-chat.test.ts`: shared-loop and admission integration tests.
- `docs/agents/sessions.md`, `docs/agents/architecture.md`, and
  `docs/agents/deploy-and-runtime.md`: channel and restart invariants.

### Task 1: Define chat mutation contracts and session identity

**Files:**

- Modify: `packages/core/src/control-ui.ts`
- Modify: `packages/core/src/sessions.ts`
- Test: `packages/core/test/control-ui.test.ts`
- Test: `packages/core/test/sessions.test.ts`

**Interfaces:**

- Produces:
  - `ControlUiPromptRequest`
  - `ControlUiPromptResult`
  - `ControlUiSessionCreateRequest`
  - `ControlUiActionRequest`
  - `ControlUiPromptRecord`
  - `ControlUiPromptDoc`
  - `SessionKind` includes `"chat"`
  - `deriveSessionTitle(prompt: string): string`

- [ ] **Step 1: Write failing `derives deterministic bounded session titles` tests**

```ts
it("derives a deterministic 80-character chat title", () => {
  const prompt = "Investigate " + "deploy failure ".repeat(10);
  const title = deriveSessionTitle(prompt);
  assert.equal(title.length, 80);
  assert.equal(title.endsWith("…"), true);
  assert.equal(title, deriveSessionTitle(prompt));
});
```

- [ ] **Step 2: Define prompt mode as `"followUp" | "steer"` and reject `"reject"` from browser
      requests; rejection is a server capability/policy response, not a composer mode**
- [ ] **Step 3: Require `requestId` as 1..128 printable ASCII characters**
- [ ] **Step 4: Add `ControlUiActionRequest` as a discriminated union for
      `"abort" | "compact" | "approve"` with exact required fields**
- [ ] **Step 5: Define `ControlUiPromptDoc` as session-scoped `{ requests: Record<string,
  ControlUiPromptRecord> }`, with request ID, task ID, session key, source, and settled state
- [ ] **Step 6: Run focused core tests**

Run: `node --test packages/core/test/control-ui.test.ts packages/core/test/sessions.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit the chat contract**

```bash
git add packages/core/src/control-ui.ts packages/core/src/sessions.ts packages/core/test
git commit -m "feat: define shared chat control contract"
```

### Task 2: Create independent owner chat sessions

**Files:**

- Modify: `packages/agent/src/sessions.ts`
- Modify: `packages/agent/src/runtime.ts`
- Test: `packages/agent/test/sessions.test.ts`

**Interfaces:**

- Consumes: `ControlUiSessionCreateRequest`, `SessionKind = "chat"`, `deriveSessionTitle`
- Produces:
  - `SessionManager.createChat(input): Promise<SessionRecord>`
  - `PhoenixRuntime.createChatSession(input): Promise<SessionRecord>`

- [ ] **Step 1: Write a failing `creates idle independent chat session` test**

```ts
it("creates an idle independent chat without starting a worker task", async () => {
  const session = await runtime.createChatSession({ title: "Web planning" });
  assert.equal(session.kind, "chat");
  assert.equal(session.state, "idle");
  assert.equal(session.taskId, null);
});
```

- [ ] **Step 2: Reuse `createWorkerConversation()` for an owner-role conversation with lifecycle
      deploy/rebuild tools removed**
- [ ] **Step 3: Store the row in `SessionsDoc` with `parentKey: MAIN_SESSION_KEY`,
      `kind: "chat"`, no durable task, and no model submission**
- [ ] **Step 4: Add `createChatSession()` to `PhoenixRuntime`**
- [ ] **Step 5: Update retention so protected main/worker semantics remain unchanged and chat rows
      age like other user-created sessions**
- [ ] **Step 6: Run the session and runtime suites**

Run: `node --test packages/agent/test/sessions.test.ts packages/agent/test/runtime.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit independent chat sessions**

```bash
git add packages/agent/src/sessions.ts packages/agent/src/runtime.ts packages/agent/test
git commit -m "feat: create independent control UI chats"
```

### Task 3: Admit durable browser prompts into selected conversations

**Files:**

- Create: `packages/agent/src/control-ui-chat-task.ts`
- Modify: `packages/agent/src/control-ui-adapter.ts`
- Modify: `packages/agent/src/runtime.ts`
- Test: `packages/agent/test/control-ui-chat.test.ts`

**Interfaces:**

- Consumes: `ControlUiPromptRequest`, `ControlUiPromptDoc`, `SubmissionSettled`
- Produces:
  - `POST /v1/sessions/main/prompt`
  - `POST /v1/sessions/:key/prompt`
  - `createControlUiChatTask(deps)` registered as `phoenix.control-ui-chat`
  - `PhoenixRuntimeOptions.onControlUiSettled?: (record, answer) => Promise<void>`
  - `PhoenixRuntime.enqueueControlUiPrompt(request): Promise<ControlUiPromptResult>`

- [ ] **Step 1: Write failing tests proving the same main `requestId` cannot admit twice**
- [ ] **Step 2: Write failing task tests that Shared Main admits to `ROOT_CONVERSATION_ID`**
- [ ] **Step 3: Write failing task tests that an independent chat admits to the
      matching `SessionRecord.conversationId`**
- [ ] **Step 4: Implement `enqueueControlUiPrompt()` as the one-transaction dedupe boundary: read
      `ControlUiPromptDoc`, return the existing result for a known request ID, otherwise create the
      task and record its task ID together**
- [ ] **Step 5: Implement checkpoint `settled`: read the answer through the runtime's existing
      conversation text helper, mark the request settled, and invoke the idempotent mirror callback**
- [ ] **Step 6: Implement task checkpoint `admit`: admit the prompt with the original request ID,
      wait on `SubmissionSettled`, and make the HTTP route a 64 KiB-validated `202` response**
- [ ] **Step 7: Install `phoenix.control-ui-chat` once at runtime construction and pass the optional
      owner-channel mirror callback from runtime options**
- [ ] **Step 8: Run adapter and durable-task tests**

Run: `node --test packages/agent/test/control-ui-chat.test.ts packages/agent/test/control-ui-adapter.test.ts`

Expected: PASS.

- [ ] **Step 9: Commit durable web admission**

```bash
git add packages/agent/src/control-ui-chat-task.ts packages/agent/src/control-ui-adapter.ts packages/agent/src/runtime.ts packages/agent/test
git commit -m "feat: admit control UI prompts to Phoenix"
```

### Task 4: Mirror Shared Main to owner Telegram

**Files:**

- Modify: `packages/channel-telegram/src/telegram.ts`
- Modify: `packages/agent/src/control-ui-adapter.ts`
- Modify: `packages/agent/src/index.ts`
- Test: `packages/channel-telegram/test/delivery.test.ts`
- Test: `packages/agent/test/control-ui-chat.test.ts`

**Interfaces:**

- Consumes: `TelegramDeliveryQueue`, `enqueueTelegramMessage`, `redactText`
- Produces:
  - `enqueueControlUiTelegramMirror(queue, requestId, ownerChatId, role, text)`
  - stable IDs `web:<requestId>:input` and `web:<requestId>:output`

- [ ] **Step 1: Write failing queue tests proving input/output mirror IDs deduplicate across retries**
- [ ] **Step 2: Write a failing redaction test for `Bearer` and API-key-shaped text in both mirrored
      input and output**
- [ ] **Step 3: Implement `enqueueControlUiTelegramMirror()` through `redactText` and the existing
      `TelegramDeliveryQueue.enqueueMessage()`**
- [ ] **Step 4: Pass owner-only mirror callbacks from `packages/agent/src/index.ts` into the
      durable control-chat task through the adapter/runtime`
- [ ] **Step 5: Mirror only Shared Main Web-origin turns; never mirror independent browser sessions**
- [ ] **Step 6: Add a test that rerunning the task's `settled` phase re-enqueues the same stable
      IDs without duplicate queue rows**
- [ ] **Step 7: Do not mirror Telegram-origin turns a second time; those already deliver through the
      current queue and become visible in Shared Main through Pi Durable observation**
- [ ] **Step 8: Run delivery and chat tests**

Run: `node --test packages/channel-telegram/test/delivery.test.ts packages/agent/test/control-ui-chat.test.ts`

Expected: PASS.

- [ ] **Step 9: Commit owner Telegram mirroring**

```bash
git add packages/channel-telegram/src/telegram.ts packages/channel-telegram/test packages/agent/src packages/agent/test
git commit -m "feat: mirror shared main control UI turns to Telegram"
```

### Task 5: Add steer, abort, compact, and approval controls

**Files:**

- Modify: `packages/agent/src/control-ui-adapter.ts`
- Modify: `packages/watchdog/src/dashboard.ts`
- Modify: `packages/watchdog/test/dashboard.test.ts`
- Test: `packages/agent/test/control-ui-chat.test.ts`

**Interfaces:**

- Consumes: `PhoenixRuntime.enqueueControlUiPrompt`, `abort`, `compact`, `resolveApproval`
- Produces:
  - `POST /v1/sessions/:key/actions/steer`
  - `POST /v1/sessions/:key/actions/abort`
  - `POST /v1/sessions/:key/actions/compact`
  - `POST /v1/approvals/:requestId`

- [ ] **Step 1: Write failing capability tests for disabled actions on main versus independent
      sessions**
- [ ] **Step 2: Route Shared Main Steer through the same durable
      `enqueueControlUiPrompt()` task with `whenBusy: "steer"`; do not use the subagent-only
      `SessionManager.steer` restriction**
- [ ] **Step 3: Resolve compact/abort by `SessionRecord.conversationId`, never by raw browser IDs**
- [ ] **Step 4: Require approval `requestId`, `allow`, actor, and optional reason; pass the result
      through `PhoenixRuntime.resolveApproval`**
- [ ] **Step 5: Add the exact mutation paths to the authenticated watchdog proxy allowlist**
- [ ] **Step 6: Run agent and dashboard tests**

Run: `node --test packages/agent/test/control-ui-chat.test.ts packages/watchdog/test/dashboard.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit explicit chat actions**

```bash
git add packages/agent/src/control-ui-adapter.ts packages/agent/test/control-ui-chat.test.ts packages/watchdog/src/dashboard.ts packages/watchdog/test/dashboard.test.ts
git commit -m "feat: add control UI chat actions"
```

### Task 6: Complete the Chat workspace and defaults

**Files:**

- Modify: `packages/watchdog/src/dashboard-ui-shell.ts`
- Modify: `packages/watchdog/src/dashboard-ui-client.ts`
- Modify: `packages/watchdog/src/dashboard-ui-styles.ts`
- Test: `packages/watchdog/test/dashboard-ui.test.ts`

**Interfaces:**

- Consumes: Phase B read model and Phase C mutation routes
- Produces: Shared Main default, independent New Session, bounded transcript, composer, tool
  activity, pending prompt, retry, approval, and reconnect UI

- [ ] **Step 1: Replace the Phase A Chat placeholder only when capabilities report
      `prompts: true`**
- [ ] **Step 2: Default the selected session to `agent:main:main` and label its scope `Shared Main`**
- [ ] **Step 3: Add New Session using `POST /api/control/v1/sessions`, then select the returned
      `SessionRecord.key`**
- [ ] **Step 4: Add Enter-to-send, Shift+Enter newline, per-session draft persistence, streaming,
      queued position, compact tool cards, and optional expanded tool output**
- [ ] **Step 5: Add explicit Steer, Stop, Compact, approval, rename, and retry controls only when
      the selected session reports capability**
- [ ] **Step 6: Keep reasoning off by default and expose it only as an explicit settings toggle**
- [ ] **Step 7: Run renderer tests and the full watchdog package tests**

Run: `node --test packages/watchdog/test/dashboard-ui.test.ts packages/watchdog/test/dashboard.test.ts`

Expected: PASS.

- [ ] **Step 8: Commit the Chat workspace**

```bash
git add packages/watchdog/src/dashboard-ui*.ts packages/watchdog/test
git commit -m "feat: add Phoenix shared chat workspace"
```

### Task 7: Document channel semantics and verify the branch

**Files:**

- Modify: `docs/agents/architecture.md`
- Modify: `docs/agents/sessions.md`
- Modify: `docs/agents/deploy-and-runtime.md`

**Interfaces:**

- Consumes: completed Shared Chat
- Produces: documented shared-conversation, deduplication, redaction, and restart boundaries

- [ ] **Step 1: Document that Shared Main is one Pi Durable conversation admitted from Web and
      Telegram**
- [ ] **Step 2: Document `web:<requestId>:input/output` mirror IDs and owner-only delivery**
- [ ] **Step 3: Document busy-send follow-up, explicit steer, reconnect reconstruction, and
      adapter-unavailable degradation**
- [ ] **Step 4: Run complete verification**

Run: `pnpm check && pnpm test && pnpm docs:check`

Expected: PASS.

- [ ] **Step 5: Commit Shared Chat documentation**

```bash
git add docs/agents
git commit -m "docs: document shared Phoenix chat"
```
