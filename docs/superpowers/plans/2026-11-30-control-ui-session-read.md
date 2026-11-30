# Phoenix Session Read Model Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose a read-only, redacted Phoenix session and transcript projection to the watchdog control UI through a loopback-only agent adapter.

**Architecture:** Pi Durable remains the only session/transcript source. The agent serves a fixed Unix-socket HTTP contract using existing runtime/session APIs, and watchdog proxies only explicit allowlisted routes behind its current authentication boundary.

**Tech Stack:** Node built-ins, TypeScript 7, Pi Durable conversation APIs, Unix-domain HTTP, SSE, node:test.

**Spec:** `docs/superpowers/specs/2026-11-30-control-ui-design.md`

## Global Constraints

- Watchdog must never read agent SQLite or Pi Durable tables directly.
- `packages/watchdog` remains dependent only on Node built-ins.
- The loopback adapter listens only on a Unix-domain socket with owner-only permissions.
- Proxy methods and paths are explicit; no wildcard reverse proxy.
- Browser transcript content is redacted before serialization.
- Read-only Phase B does not add a browser prompt mutation.
- The control UI retains the last valid projection if the agent adapter is unavailable.
- Run `pnpm check`, `pnpm test`, and `pnpm docs:check`.

## Review Focus

- Agent restart with an open dashboard SSE connection: watchdog ends stale streams and reconnects
  after the socket returns. Pin with adapter/proxy lifecycle tests.
- Oversized or adversarial transcript requests: limit and cursor values are clamped, and raw
  paths/IDs cannot reach the socket. Pin with proxy validation tests.
- Missing conversation or deleted session: return 404 without exposing whether another user owns a
  conversation. Pin with adapter route tests.
- Secret-bearing tool output: only redacted text reaches the JSON response. Pin with projection
  tests.
- Stale `SessionsDoc` phase/state combinations: projections preserve Phoenix's normalized
  authoritative state. Pin with existing session tests plus projection assertions.

---

## File Structure

- `packages/core/src/control-ui.ts`: shared agent-side control UI DTO definitions and guards.
- `packages/core/src/index.ts`: exports control UI contract types.
- `packages/agent/src/control-ui-projection.ts`: projects `SessionsDoc`, transcript entries, and live
  state through redaction.
- `packages/agent/src/control-ui-adapter.ts`: loopback-only HTTP/SSE server.
- `packages/agent/src/control-ui-adapter.test.ts` or `packages/agent/test/control-ui-adapter.test.ts`:
  transport and projection integration coverage.
- `packages/agent/src/runtime.ts`: exposes projection and transcript methods from the runtime.
- `packages/agent/src/index.ts`: starts/stops the adapter with the agent lifecycle.
- `packages/watchdog/src/agent-control-proxy.ts`: explicit Unix-socket proxy.
- `packages/watchdog/src/dashboard.ts`: authenticated `/api/control/*` routes.
- `packages/watchdog/test/dashboard.test.ts`: proxy auth/path/SSE tests.
- `docs/agents/architecture.md` and `docs/agents/sessions.md`: adapter and projection invariants.

### Task 1: Define the read-model contract

**Files:**

- Create: `packages/core/src/control-ui.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/control-ui.test.ts`

**Interfaces:**

- Produces:
  - `ControlUiCapabilities`
  - `ControlUiSession`
  - `ControlUiTranscriptEntry`
  - `ControlUiTranscriptPage`
  - `ControlUiSessionSnapshot`

- [ ] **Step 1: Write failing DTO guard tests for valid, malformed, and oversized transcript pages**

```ts
it("clamps transcript request bounds", () => {
  assert.deepEqual(normalizeControlUiTranscriptRequest({ limit: 10_000 }), {
    limit: 50,
    before: undefined,
  });
});
```

- [ ] **Step 2: Add `CONTROL_UI_TRANSCRIPT_LIMIT = 50`**
- [ ] **Step 3: Define `ControlUiCapabilities` with `sessionsRead`, `transcriptRead`, `events`,
      `prompts`, `steer`, `cancel`, `compact`, and `approvals` booleans**
- [ ] **Step 4: Add `normalizeControlUiTranscriptRequest(value)` with string cursor validation and
      `1..50` clamping**
- [ ] **Step 5: Run the focused core tests**

Run: `node --test packages/core/test/control-ui.test.ts`

Expected: PASS.

- [ ] **Step 6: Commit the read-model contract**

```bash
git add packages/core/src/control-ui.ts packages/core/src/index.ts packages/core/test/control-ui.test.ts
git commit -m "feat: define control UI read contract"
```

### Task 2: Project sessions and transcripts from Pi Durable

**Files:**

- Create: `packages/agent/src/control-ui-projection.ts`
- Modify: `packages/agent/src/runtime.ts`
- Modify: `packages/agent/src/sessions.ts`
- Test: `packages/agent/test/control-ui-projection.test.ts`

**Interfaces:**

- Consumes: `SessionManager.list()`, `SessionRecord`, Pi Durable conversation entries, `redactText`
- Produces on `PhoenixRuntime`:
  - `controlUiCapabilities(): ControlUiCapabilities`
  - `controlUiSnapshot(): Promise<ControlUiSessionSnapshot>`
  - `controlUiTranscript(key: string, request?: ControlUiTranscriptRequest): Promise<ControlUiTranscriptPage | undefined>`

- [ ] **Step 1: Write failing `projects main and worker sessions` test**

```ts
it("projects main and worker sessions without internal IDs", () => {
  const page = projectControlUiSessions([main, worker]);
  assert.equal(page[0]?.key, MAIN_SESSION_KEY);
  assert.equal("conversationId" in page[0]!, false);
});
```

- [ ] **Step 2: Write a failing redaction test containing a Bearer token in assistant text**
- [ ] **Step 3: Implement `projectControlUiSessions(records)` with no conversation IDs or task IDs**
- [ ] **Step 4: Implement bounded transcript extraction that uses shared `textOf`/`thinkingOf`
      helpers and never serializes raw model internals**
- [ ] **Step 5: Add the three `PhoenixRuntime` methods and keep the adapter projection read-only**
- [ ] **Step 6: Run focused agent tests**

Run: `node --test packages/agent/test/control-ui-projection.test.ts packages/agent/test/sessions.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit session projection**

```bash
git add packages/agent/src/control-ui-projection.ts packages/agent/src/runtime.ts packages/agent/src/sessions.ts packages/agent/test
git commit -m "feat: project Phoenix sessions for control UI"
```

### Task 3: Serve the loopback read adapter

**Files:**

- Create: `packages/agent/src/control-ui-adapter.ts`
- Modify: `packages/agent/src/index.ts`
- Test: `packages/agent/test/control-ui-adapter.test.ts`

**Interfaces:**

- Consumes: runtime read methods from Task 2
- Produces:
  - `createControlUiAdapter(runtime, options?): ControlUiAdapter`
  - `ControlUiAdapter.start(): Promise<{ socketPath: string }>`
  - `ControlUiAdapter.stop(): Promise<void>`

- [ ] **Step 1: Write failing tests for `GET /v1/capabilities`, `GET /v1/sessions`, and
      `GET /v1/sessions/:key/transcript`**
- [ ] **Step 2: Add a request-size limit of `64 KiB` and reject unsupported methods with 405**
- [ ] **Step 3: Implement server startup with a Unix-domain socket at
      `<dataDir>/phoenix-control.sock`, unlinking only that exact stale path**
- [ ] **Step 4: Apply mode `0o600` to the socket and fail startup if the parent data directory is
      not accessible**
- [ ] **Step 5: Wire adapter start after runtime creation, stop before runtime close, and emit an
      explicit fatal startup error if the adapter cannot bind**
- [ ] **Step 6: Run adapter tests and a typecheck**

Run: `node --test packages/agent/test/control-ui-adapter.test.ts && pnpm --filter @pi-phoenix/agent typecheck`

Expected: PASS.

- [ ] **Step 7: Commit the loopback adapter**

```bash
git add packages/agent/src/control-ui-adapter.ts packages/agent/src/index.ts packages/agent/test/control-ui-adapter.test.ts
git commit -m "feat: serve control UI read adapter"
```

### Task 4: Add the authenticated watchdog proxy

**Files:**

- Create: `packages/watchdog/src/agent-control-proxy.ts`
- Modify: `packages/watchdog/src/dashboard.ts`
- Test: `packages/watchdog/test/dashboard.test.ts`

**Interfaces:**

- Consumes: `supervisor.paths.dataDir` and loopback socket from Task 3
- Produces:
  - `proxyAgentControlRequest(req, res, options): Promise<boolean>`
  - exact public routes under `/api/control/v1/capabilities`, `/api/control/v1/sessions`, and
    `/api/control/v1/sessions/:key/transcript`

- [ ] **Step 1: Write failing dashboard tests for authenticated, unauthorized, missing-adapter,
      invalid-path, and unsupported-method cases**
- [ ] **Step 2: Implement explicit route parsing that accepts only encoded `agent:<agent>:<session>`
      keys**
- [ ] **Step 3: Connect to the Unix socket with Node's `http.request({ socketPath, path })`**
- [ ] **Step 4: Stream response status, safe headers, and body without exposing the socket path**
- [ ] **Step 5: Map connection refusal to `503 { error: "Agent control adapter unavailable" }`**
- [ ] **Step 6: Run the dashboard tests**

Run: `node --test packages/watchdog/test/dashboard.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit the proxy**

```bash
git add packages/watchdog/src/agent-control-proxy.ts packages/watchdog/src/dashboard.ts packages/watchdog/test/dashboard.test.ts
git commit -m "feat: proxy Phoenix session read API"
```

### Task 5: Stream live session state

**Files:**

- Modify: `packages/agent/src/control-ui-adapter.ts`
- Modify: `packages/agent/src/control-ui-projection.ts`
- Modify: `packages/watchdog/src/agent-control-proxy.ts`
- Modify: `packages/watchdog/src/dashboard-ui-client.ts`
- Test: `packages/agent/test/control-ui-adapter.test.ts`
- Test: `packages/watchdog/test/dashboard.test.ts`

**Interfaces:**

- Consumes: `harness.observeConversation(...)` and Task 4 proxy
- Produces:
  - `GET /v1/events?session=<key>` SSE
  - `snapshot`, `session`, and `transcript` SSE events

- [ ] **Step 1: Write a failing SSE test that receives an initial snapshot and then a redacted live
      state update**
- [ ] **Step 2: Observe the selected conversation with an upstream `observeConversation` call**
- [ ] **Step 3: Emit heartbeat comments every 15 seconds and detach observers on close**
- [ ] **Step 4: Stream the SSE response through the same authenticated watchdog proxy**
- [ ] **Step 5: Make the Phase A Sessions route consume the stream and keep its last snapshot on
      reconnect**
- [ ] **Step 6: Run focused tests**

Run: `node --test packages/agent/test/control-ui-adapter.test.ts packages/watchdog/test/dashboard.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit session live state**

```bash
git add packages/agent/src/control-ui-adapter.ts packages/agent/src/control-ui-projection.ts packages/watchdog/src packages/watchdog/test packages/agent/test
git commit -m "feat: stream Phoenix session state"
```

### Task 6: Enable read-only sessions and document boundaries

**Files:**

- Modify: `packages/watchdog/src/dashboard-ui-client.ts`
- Modify: `docs/agents/architecture.md`
- Modify: `docs/agents/sessions.md`

**Interfaces:**

- Consumes: completed `/api/control` read model
- Produces: searchable read-only Sessions UI and documented owner-only projection

- [ ] **Step 1: Replace the Sessions placeholder with session list, detail, usage, phase, transcript,
      loading, empty, and error states**
- [ ] **Step 2: Keep prompt/action controls disabled with a capability explanation**
- [ ] **Step 3: Document the Unix-socket ownership, proxy allowlist, transcript limit, redaction, and
      SSE observer lifecycle**
- [ ] **Step 4: Run full verification**

Run: `pnpm check && pnpm test && pnpm docs:check`

Expected: PASS.

- [ ] **Step 5: Commit read-only sessions**

```bash
git add packages/watchdog/src/dashboard-ui-client.ts docs/agents
git commit -m "feat: add read-only control UI sessions"
```
