# Architecture

For the pictures — container topology, deploy lifecycle, the agent loop, tool exposure and durable state — see [architecture-map.md](architecture-map.md). For full rationale and state diagrams, see [docs/DESIGN.md](../DESIGN.md). Before adding a new mechanism, check [pi-durable-alignment.md](pi-durable-alignment.md) — most of what Phoenix needs already exists upstream.

## Workspace Packages

- `packages/core` (`@pi-phoenix/core`) — shared message-content readers (`content.ts`: `textOf`/`thinkingOf`, one place for the `thinking`/`redacted` shape), bounded HTTP byte collection (`bounded-bytes.ts`; callers retain their own headers, limits, parsing, and status policy), shared config (`phoenix.config.json`, validated by a closed-set schema whose rejections the dashboard's PUT repeats so the editor cannot store what the agent would discard), RBAC roles, persona manager, IPC path helpers, atomic JSON helpers (`writeFileAtomic`/`writeJsonAtomic`: temp file in the target's directory, `randomUUID` name, `wx` create, cleaned up after failed writes and renames; watchdog reuses these through the node-only entry point, while the standalone host broker keeps its own equivalent writer), the SQLite FTS5 memory index manager, audit utilities, backup storage (`backups/index.ts`, re-exported by the stable `backups.ts` facade), deploy drift reporting (`deploy/{tree,git,report,format}.ts`, re-exported by `deploy-report.ts`), and secret redaction (`redact.ts`: known token formats, URL credentials, `Bearer` headers, PEM blocks, assignment-shaped secrets).
- `packages/channel-telegram` (`@pi-phoenix/channel-telegram`) — grammY Telegram bot adapter. `TELEGRAM_COMMAND_GROUPS` is the single command table for `/help` and the ☰ menu, and a test compares it with `README.md`'s hand-written list (#121); `/start` and `/status` render the same facts through `formatStatusLines()`. Also inline approval buttons, one error wrapper that replies with a redacted message (`replyRedacted` covers the inline `catch` paths, including the `/compact` result), and the single redaction choke point for everything user-visible (`sendChunked`, live progress edits, failure/abort finalisation, approval summaries).
- `packages/agent` (`@pi-phoenix/agent`) — Pi Durable agent runtime (`runtime.ts`), agent-owned memory tool and compaction-hook registration (`memory.ts`), the Phoenix tools and the `beforeTool` gate in `src/tools/`, the hot zone (`hotzone.ts`), durable cron/heartbeat, hot-loadable plugins, MCP stdio bridge, and approval gates.
  `src/sessions.ts` is now the composition root: `sessions/subagent-task.ts` runs one worker
  submission, `sessions/lifecycle.ts` is the compatibility façade over `sessions/admission.ts`
  (creation and task admission), `sessions/steering.ts` (steer and continue), and
  `sessions/closure.ts` (close); transaction ownership remains in the operation that commits each
  admission or state transition. `sessions/supervisor.ts` owns
  liveness/nudge/reclaim, `sessions/messaging.ts` the inter-session bus, and
  `sessions/{maintenance,budget,lease,reports,tools,types}.ts` the smaller pieces; every method's
  logic moved verbatim and `test/sessions-surface.test.ts` pins the pre-split export/prototype
  surface (#122).
  `src/runtime.ts` is being split the same way (#122 criterion 3): `runtime/status.ts` renders the
  live progress line (`formatLiveStatus`, thinking and the running-output tail), `runtime/usage.ts`
  aggregates token/cost totals, `runtime/entry-text.ts` reads assistant-entry text,
  `runtime/agent-change.ts` builds the per-turn agent change; `runtime/tooling.ts` owns model
  thinking/compaction resolution, the tool-exposure surface and the tool-call counter flush;
  `runtime/usage.ts` also owns the `/usage` reader and the dashboard snapshot writer; `runtime/backup.ts` owns the backup
  set (sources, worker-thread copy, 60 s schedule); `runtime/control.ts` the deploy/rebuild/view
  surface; `runtime/lifecycle.ts` the heartbeat file, the 60 s
  maintenance tick, boot-notice import and the ordered close; `runtime/conversation.ts` the turn path (`prepareConversation`, `prompt`,
  abort/reset/compact) and the Telegram user ↔ conversation mapping — which is why the factory now
  hands `prepareConversation` to `runtime/control-ui.ts` instead of defining it itself; and the returned object's remaining surfaces are built by
  `runtime/{skills,approvals,plugins,mcp,sessions,control-ui}.ts` — each a
  `(deps) => Pick<PhoenixRuntime, …>` constructor, so the interface keeps typing every member and
  its parameters. The public types (`PhoenixRuntime`, its options, prompt/prune shapes) live in
  `runtime/types.ts` and are re-exported, so `runtime.ts` (1,895 → 631 lines) is the composition
  root only, and `test/runtime-surface.test.ts` pins the pre-split export list, every runtime member
  with its arity, and the helper output for fixed inputs.
  `src/cron.ts` is the stable cron façade: `CronManager` owns job admission/removal and `phoenix-cron` tool registration; `src/cron-task.ts` owns schedule/heartbeat policy and the registered durable task phases. The task factory remains the recovery boundary, and heartbeat classifier choices are checkpointed in the task-scoped decision doc by scheduled tick before the heartbeat is admitted.
  `src/tools/lifecycle.ts` is the composition root only (options, prompt sections, the tool gate, registration array); the tools themselves live in `tools/deploy.ts` (`phoenix_status`, `phoenix_sync_staging`, `phoenix_preflight`, `phoenix_request_swap`, `phoenix_request_rebuild`, `phoenix_queue_wakeup`), `tools/sessions.ts` (`phoenix_sessions`, `subagent_*`), and `tools/messaging.ts` (`session_send`, `session_inbox`) — a split that a fixture test pins against the pre-#122 surface.
- `packages/watchdog` (`@pi-phoenix/watchdog`) — Zero-external-dependency supervisor (`watchdog.ts`), snapshot projection (`watchdog-status.ts`), Blue/Green slot seeder (`bootstrap.ts`), HTTP/SSE dashboard (`dashboard.ts`), and host allowlist. The dashboard keeps host, token, origin, static proxy, and upgrade checks at the server boundary; endpoint groups live in `dashboard-routes/{status-events,operations,credentials-config,backup-audit}.ts`. The dependency-free dashboard renderer composes shell, style, and client modules through `dashboard-ui.ts`, with operational endpoints and an allowlisted session read proxy. Lifecycle transitions stay in `watchdog.ts`; the status module only projects a snapshot from supervisor state. The watchdog must boot and serve the dashboard while agent code is broken. Its runtime imports are Node built-ins, its own files, and the sole cross-package value entry point, `packages/core/src/node.ts`. That entry point exposes shared code such as atomic IPC JSON helpers, backups, Control UI contracts, and OpenCode credential resolution and audit. Its transitive value imports use Node built-ins and relative paths. `ControlUiPromptDoc` lives in the agent-only `control-ui-prompt-doc.ts` so the shared Control UI contract can load without the Pi Durable SDK. `packages/watchdog/test/builtin-imports.test.ts` enforces the import boundary. Watchdog source in the image is root-owned. The container runs the agent with passwordless sudo, so this is crash supervision within a shared privilege boundary.

## Blue/Green Slot Layout

The Watchdog runs the active agent from `runtime/current` (symlink to `runtime/slots/blue` or `runtime/slots/green`).

- Each seeded slot is a self-contained pnpm workspace containing:
  - `package.json` (private root with dev toolchain `@types/node`, `oxfmt`, `oxlint`, `typescript`, plus a `docs:check` script)
  - `pnpm-workspace.yaml`, `tsconfig.base.json`, `.oxlintrc.json`, `.oxfmtrc.json`, `.seeded`
  - `packages/{core,channel-telegram,agent}` (`src/` including nested feature modules, `package.json`, `tsconfig.json`)
  - `AGENTS.md`, `docs/` and `scripts/` — the progressive-disclosure docs and drift check, copied so the agent editing a slot can read the guidance it is expected to maintain and run `pnpm docs:check` there (#22)
- Self-edits target the **inactive staging slot**; `phoenix_preflight` runs `pnpm -r typecheck`, `pnpm exec oxlint packages`, and `pnpm exec oxfmt --check packages` before `phoenix_request_swap`.
- A candidate that fails before its first healthy heartbeat rolls back to `lastKnownGoodSlot` and writes `rollback-notice.json`. A stale heartbeat from an established slot triggers a restart. Readiness requires a fresh heartbeat from the live child in the current slot and generation.

## Control UI

The watchdog dashboard evolved from a single HTML render into a split, dependency-free control shell. The design ([docs/superpowers/specs/2026-11-30-control-ui-design.md](../superpowers/specs/2026-11-30-control-ui-design.md)) preserves all existing features and adds persistent navigation, collapse controls, and browser-only preferences without a frontend build step.

### Renderer Architecture

The dashboard renderer in `packages/watchdog/src/` is split into maintainable, testable modules:

- **`dashboard-ui-shell.ts`** — Navigation HTML, persistent layout regions (primary rail, context rail, main workspace, runtime inspector), collapse controls, and restore entry points. The shell renders only once per page load.
- **`ui/styles/{theme,views,shell}.css`** — Loaded and inlined in that order by `dashboard-ui-styles.ts`, preserving the served stylesheet cascade. Theme tokens (Ember warm/neutral default, Bone light, Graphite low-chroma dark, AA-contrast accent ink) come first, operational and chat/session view styles second, and the shell grid, responsive breakpoints (expanded/compact/focus modes, modal narrow-view drawers/sheets), motion and reduced-motion rules last.
- **`dashboard-ui-client.ts`** — Assembles the browser scripts into one inline script in a fixed order. `ui/client/wiring.js` runs last to bind the shell and start bootstrap.
- **`ui/client/preferences.js`, `workspace.js`, and `transport.js`** — Preference persistence, theme and layout, route focus and modal behavior, and token-aware fetch and retry state.
- **`ui/client/runtime-elements.js`** — Initializes the shared runtime DOM references before runtime panels bind their controls.
- **`ui/client/runtime-logs.js`** — Reconnect overlap reconciliation, append/prune behavior, filtering, rendering, copy/clear controls, and autoscroll. Malformed live log frames are ignored by the runtime dispatcher without changing connection state. The viewer renders one node per line, applies live lines once per animation frame, and appends/prunes instead of rewriting `textContent`. Pruning skips a node covered by the current selection; a filter change or reconnect with no shared prefix rebuilds the list. Autoscroll only follows a reader already within 48 px of the bottom (#118, #120, #139 review).
- **`ui/client/runtime.js`** — Owns bootstrap and the SSE connection, snapshot validation and dispatch, and rendering shared runtime status. A failed bootstrap backs off automatically (1s, 2s, 4s … 30s) and keeps a manual **Retry now** control; route changes move focus to the new view heading (#120).
- **`ui/client/runtime-operations.js`** — Confirmed runtime actions and usage, backup, and audit panels, plus dashboard-token and bootstrap-retry controls.
- **`ui/client/runtime-credentials.js`** — OpenCode credential and CLI settings.
- **`ui/client/runtime-behavior-config.js`** — Runtime behavior config loading, validation, and editing.
- **`ui/client/shared.js`** — One exported client kit shared by Chat and Sessions for DOM lookups and elements, labels, control JSON responses, guarded SSE frame handling, and transcript rendering/comparison. Chat tool cards stay in the kit renderer; Sessions retains selection, page history, and cancellation in its view factory. The view harness receives this kit as a dependency so each factory remains independently testable.
- **`ui/client/views/sessions.js`** — Sessions search (debounced by 150 ms), details, transcript pagination, and reconnect state. Snapshot and transcript updates are compared field by field instead of with `JSON.stringify`, so an unchanged SSE event neither allocates nor rebuilds the DOM (#118).
- **`ui/client/views/chat.js`** — Capability-gated composer for Shared Main and independent chats with durable prompts, steer/stop/compact/approvals, live tool cards, and per-session drafts.
- **`dashboard-ui.ts`** — Composition layer: exports the single render function passed to `dashboard.ts` HTTP handler.
- **Dashboard UI tests** — `dashboard-ui-shell.test.ts`, `dashboard-ui-connection.test.ts`, `dashboard-ui-settings.test.ts`, and `dashboard-ui-chat-sessions.test.ts` run each feature area independently; shared fake browser fixtures and view harnesses live in `dashboard-ui-test-support.ts`.

### Watchdog Hot Paths

The dashboard is the surface that must keep working when everything else is degraded, so the endpoints
that run on a timer stay bounded (#118):

- **`/` (the shell)** — one gzip copy computed lazily per process, a **weak** `ETag` (`W/"…"`, over the
  uncompressed bytes: identity and gzip are different octets for the same representation), `Vary:
  Accept-Encoding`, `cache-control: no-cache` so revalidation (`304`) is possible, and `HEAD` served
  like `GET` without a body. `no-store` would have made the validator unusable.
- **`/api/events`** — writes go through `sse-writer.ts`, which checks `res.write()` backpressure,
  coalesces status snapshots (newest wins) and keeps a bounded FIFO for log lines. Nothing buffers
  without limit, the listeners are removed when the response closes, and `/api/status` reports
  `sse: { clients, droppedEvents }` so the drop policy is observable instead of a dead counter. The
  SSE frame shape is unchanged.
- **`/api/status` and every SSE status** — `last-crash.log` is cached in memory and reloaded only when
  its `mtimeMs:size` key changes (mtime compared with a 2 ms tolerance, which widens the stale window
  rather than risking a disk read per snapshot), and the cache is seeded when a crash is captured.
- **`/api/status` credential block and `auth-audit.jsonl`** — `watchdog/src/opencode-auth-status.ts` projects status using the credential resolver
  (`core/src/opencode-credentials.ts`: env, then Phoenix's `auth.json`, then the pi CLI's file as a
  fallback) is the one implementation both processes use; the supervisor imports it because that
  module is node-builtin-only. Every credential change appends one line to `<dataDir>/auth-audit.jsonl`
  — `type: "auth"`, `action: resolve|disagree|set|clear|model`, `actor`, `fingerprint`/
  `previousFingerprint` (`sha256:<8 hex> len:<n>`, never a key; both describe the dashboard store on
  a dashboard event), `effectiveFingerprint`/`effectiveSource` when another store wins precedence,
  `entriesRemoved` on a clear, `result.state` and `restartRequested`. Loading a config writes nothing:
  the boot events come from `recordBootCredentialAudit()` at the boot site. The file is `0600`, append-only, and rotates to `.1` at 128 KiB, so it is bounded
  without rewriting a file the agent process also appends to.
- **The credential store has one guarded writer (#142).** `writeAuthFileAtomic()` in
  `watchdog/src/opencode-auth.ts` remains the dashboard-facing facade and guarded writer for `auth.json`; `opencode-auth-status.ts` owns status projection and `opencode-auth-cli.ts` owns CLI diagnostics, and it refuses two things
  before touching the disk: a write from a test process (`NODE_TEST_CONTEXT`, which `node:test` sets)
  to any path outside `os.tmpdir()`, and any write outside `os.tmpdir()` from a caller that did not
  pass `allowRealStore` — which only the dashboard routes do. The second rule exists because a bare
  `node -e` probe carries no test marker: a probe that resolved the live paths emptied the store to
  `{}`, which is byte-identical to a deliberate clear. A write that leaves no provider entries now
  warns, and a non-clear one records `action: "set"`, `actor: "probe"`, `fingerprint: null`, so an
  emptied store cannot pass for an operator action. A refusal on the HTTP surface answers `409` with
  the protected path, not an opaque `500`.
- **`/api/audit`** — a 256 KiB tail read of `deploy-history.jsonl` (the partial first line is dropped
  before it is parsed). The file is **never rewritten**: the agent appends to the same file, so a
  compaction pass would race it and can lose an audit event (#139 review). A reader is bounded by
  bytes; the file itself is not.
- **Control proxy** — the streaming inactivity timeout is eight agent heartbeats (2 min) instead of 45 s,
  so a live stream is not cut because a heartbeat was late.

The existing `/api/status`, `/api/events` (SSE), `/api/usage`, `/api/audit`, `/api/backups`, `/api/auth/opencode`, `/api/config`, `/api/actions/*` endpoints are **unchanged**. The browser consumes these exact APIs as before; the new shell simply organizes their display.

### Browser Presentation State

**Presentation state only** lives in `localStorage`:

- **Theme:** `"ember"` (default), `"bone"`, or `"graphite"`. Stored and restored per browser.
- **Collapsed regions:** one global set per browser session, and **each region collapses independently** (#120). `collapsedRegions` is the stored source of truth; the workspace mode is derived from it.
- **Workspace mode:** a shortcut that writes a preset — `"expanded"` (none collapsed), `"compact"` (context rail and runtime inspector collapsed), `"focus"` (all three collapsed). A manual toggle never snaps back to a preset, so any other combination is reported as `"custom"` and no mode button is pressed. Restoring one region restores only that region.
- **Collapsed Overview panels:** an independent persisted set for each operational panel. Narrow-view rail/sheet visibility remains a transient modal presentation so a first mobile load does not cover the workspace.
- **Chat behavior defaults:** show tool activity, expand tool output, preserve drafts, Enter sends, default landing surface, default chat scope. Only preferences the client actually reads are offered in Settings; per-session drafts are presentation-only and keyed by public session key.

Runtime and session state **never** live in browser storage. All durable state remains in watchdog APIs and Pi Durable SQLite.

### Routes & Feature Mapping

**Phase A live routes** (existing features, new navigation):

- **Overview:** Independently collapsible Blue/Green slot, runtime pulse (heartbeat age, process health, PID), attention, token usage (cost, cached input/output tokens), SQLite backup (create, download, prune), and deploy audit panels (swap/restart events with timestamps).
- **Runtime:** Blue/Green management via swap/restart/rollback actions (require explicit confirm), OpenCode auth and model selection (including **Disconnect** and a preserved custom model), runtime config editor (`phoenix.config.json` with hot-reload), searchable/copyable live logs, the noVNC desktop link, and the last crash log (if present). Saving OpenCode settings asks for confirmation because it restarts the active slot.
- **Settings:** Appearance (theme), workspace mode, and chat behavior defaults (browser preferences only).

The two persistent side rails carry live snapshot data rather than placeholder text: **Context** shows the active slot, last-known-good slot, generation and last swap reason; the **Runtime Inspector** shows PID, uptime, heartbeat age and consecutive crashes, and links to the crash log. There is no Automations route — it was a permanently disabled stub (#120).

**Phase B live route**

- **Sessions** shows searchable Phoenix sessions with parent and worker relationships, lifecycle state,
  model, usage and budgets, and a paged transcript. The selected session streams updates; its mutation
  buttons stay disabled because mutations belong to Chat, but `main` and `chat` sessions offer
  **Open in Chat**, which switches route and selects that conversation.

**Phase C live route**

- **Chat** defaults to `agent:main:main` ("Shared Main") — or to an independent session when the
  Settings default scope says so — and can create or select independent
  `chat` sessions. It submits prompts, steers, stops, compacts, and resolves approvals only when the
  adapter reports the matching capability. Collapsed tool output is a real `<details>` disclosure with
  a `<summary>` and the full output in a `<pre>`; every pending approval renders with its own
  Approve/Deny pair; one mutation runs at a time. Queued prompts report their task, live tool activity
  is compact by default, and failed mutations keep the draft. Per-session drafts restore on load and
  on every conversation switch, and a new conversation opens in a `<dialog>` instead of a blocking
  `prompt()`.
- Shared Main is one Pi Durable conversation admitted by both the browser and Telegram. Browser
  prompts are durable tasks; a reload reconstructs the same transcript from the projection.

### Session Read API

The agent starts a Unix HTTP listener at `<dataDir>/phoenix-control.sock` with mode `0600`.
Watchdog and the agent share an OS user in the deployment. The watchdog uses the existing dashboard
host allowlist and authentication for all four routes, including SSE. It forwards only the request
fields shown here and does not forward the dashboard token or upstream response headers.

| Dashboard GET                                     | Agent GET                             | Accepted query fields |
| ------------------------------------------------- | ------------------------------------- | --------------------- |
| `/api/control/v1/capabilities`                    | `/v1/capabilities`                    | —                     |
| `/api/control/v1/sessions`                        | `/v1/sessions`                        | —                     |
| `/api/control/v1/sessions/:encodedKey/transcript` | `/v1/sessions/:encodedKey/transcript` | `limit`, `before`     |
| `/api/control/v1/events`                          | `/v1/events`                          | `session`             |

A session row carries `continuable` (#141) alongside `wedged`: `true` means a `failed` row stopped at
its tool-round cap and `subagent_continue` can start a fresh run on the same context. A refused
resume writes nothing (the worker accounting reset is gated on the budget, lease and concurrency
checks), and `close()` retries once when a resume moves the row under it. It is an
additive field on purpose — a new `state` value would be rejected by the validators baked into the
dashboard image. See [sessions.md](sessions.md#durable-execution-p2).

The proxy's shared protocol helpers use no package dependencies at runtime. Only the agent reads
Pi Durable. It resolves public keys against `SessionsDoc` before reading a conversation and applies
secret redaction before serialization. See [sessions.md](sessions.md) for the read model.

Mutations use the same authenticated proxy with an explicit POST allowlist; anything else is 404,
and other methods return 405. Bodies are limited to 64 KiB and forwarded as `application/json`. A
`content-length` that is not a plain non-negative integer is answered `400` rather than parsed to
`NaN` (which reads as "no body"), and a failed dispatch is logged through `redactText()` while the
response stays a generic `503` — the dashboard can be reachable without auth:

| Dashboard POST                                         | Agent POST                                 | Body                                   |
| ------------------------------------------------------ | ------------------------------------------ | -------------------------------------- |
| `/api/control/v1/sessions`                             | `/v1/sessions`                             | `{ title? }`                           |
| `/api/control/v1/sessions/:encodedKey/prompt`          | `/v1/sessions/:encodedKey/prompt`          | `{ requestId, text, mode }`            |
| `/api/control/v1/sessions/:encodedKey/actions/steer`   | `/v1/sessions/:encodedKey/actions/steer`   | `{ requestId, text }`                  |
| `/api/control/v1/sessions/:encodedKey/actions/abort`   | `/v1/sessions/:encodedKey/actions/abort`   | `{ action: "abort" }`                  |
| `/api/control/v1/sessions/:encodedKey/actions/compact` | `/v1/sessions/:encodedKey/actions/compact` | `{ action: "compact", instructions? }` |
| `/api/control/v1/approvals/:requestId`                 | `/v1/approvals/:requestId`                 | `{ allow, actor, reason? }`            |

The agent admits a prompt through the durable `phoenix.control-ui-chat` task, so the HTTP response
is `202` with the task ID rather than the answer. Both of its phases commit a state: a missing
conversation ends the task `failed` and settles the prompt record, an admission that already exists
is adopted if it settled and otherwise ends the task `aborted` (its settlement memo reaches the task
that made it, so waiting here would park forever). The answer reaches the owner channel **before**
the terminal commit, so a crash in that window replays the mirror on the rerun instead of dropping
it; the delivery queue dedupes by `web:<requestId>:<role>` and a task memo keeps a rerun from
calling the sink twice. Web-origin Shared Main turns are mirrored to the
owner Telegram chat as `web:<requestId>:input` and `web:<requestId>:output` after redaction;
independent chats and Telegram-origin turns are not mirrored.

Control UI read projections are split by responsibility: `control-ui-transcript.ts` owns transcript
paging and cursor generation, `control-ui-session-projection.ts` owns session/snapshot shaping,
`control-ui-live.ts` owns live activity and approval projections, and `control-ui-session-keys.ts`
owns public-key aliasing. `control-ui-projection.ts` resolves the selected key to a durable
conversation and composes those projections; its public keys, payloads, and paging cursors stay
stable across reconnects.

The SSE stream emits `snapshot`, `session`, and `transcript` events and sends heartbeat comments every
15 seconds. `session.live.approvals` lists only approvals whose tool task belongs to the selected
conversation; the session-wide approvals document is watched once per stream, not read per tick, so
a new approval reaches an open stream without another live-state change. The adapter detaches the selected Pi Durable observer on disconnect or shutdown. When
an agent stops, the proxy closes the stale stream and the Sessions view keeps the last valid
projection in memory while it reconnects. A missing socket returns HTTP 503. Existing dashboard
endpoints, including the independent operational SSE stream, continue to serve.

### Runtime Behavior During Watchdog Operations

The control shell depends on the watchdog process (`packages/watchdog/src/watchdog.ts`). The dashboard server **stops with watchdog termination** but survives and continues serving **during agent child lifecycle events** (crash, restart, slot swap, rollback) while the watchdog supervisor remains alive:

**Agent child restart or crash:**

- The HTTP listener remains running and responsive.
- SSE stream (`/api/events`) notifies the browser of heartbeat timeout or resume.
- The browser preserves the last valid runtime snapshot and shows "Live stream reconnecting" status while SSE reconnects.
- Invalid or incomplete snapshot updates are rejected by `buildSnapshotView` before DOM mutation, so stale data never corrupts the display.

**Blue/Green slot swap or agent rebuild:**

- Dashboard remains available throughout the swap. The `/api/status` endpoint shows the transitional state and eventual active slot.
- When the new slot's first heartbeat arrives, SSE sends the updated generation and slot symlink.
- Both slot pathways (blue and green) are always rendered; the UI shows the current active symlink and permits operators to trigger swap/restart/rollback only after explicit confirmation.

**Stale heartbeat display:**

- When heartbeat updates stop arriving (agent crash or unresponsive), the UI shows the last received timestamp in the "Heartbeat" field (e.g., "5m 23s ago").
- No pre-deadline warning or degraded state is displayed. SSE delivers new snapshots only when watchdog status changes (heartbeat received, process exit, swap/rollback events).

**Browser state across agent restarts:**

- Theme, workspace mode (expanded/compact/focus), collapsed regions, collapsed Overview panels, and chat behavior defaults persist in `localStorage` and survive agent restarts.
- Runtime and session state never lives in browser storage — all durable state is served fresh via API and SSE after reconnect.

**Watchdog restart/container stop:**

- If the watchdog process terminates, the HTTP listener on 127.0.0.1:3030 becomes unavailable. The browser cannot recover without watchdog restart.

### Testing

- Dashboard HTTP, authorization, SSE, and action endpoints retain existing integration tests.
- Renderer unit tests verify navigation landmarks, collapse state, theme rendering, and accessible labels.
- Browser-state tests verify snapshot validation, reconnect/live log chronology, global mutation feedback, coherent mode normalization, actionable restore-button persistence, and preference persistence to `localStorage`; executable fake-DOM tests cover narrow-sheet inert state, focus movement/trapping/return, and dismissal.

## Live Progress & Output Redaction

- `formatLiveStatus()` (`packages/agent/src/runtime/status.ts`) turns `pi.live` into the Telegram progress line: run/compaction/approval/retry state plus the **tail of the running tool's retained output** (last 8 lines, 160 chars each, `droppedLines` summarised as `(+N earlier lines)`).
- Thinking levels are resolved against the selected model (`resolveThinkingLevel`, `/status` shows the effective level and the supported set).
- `Telegram` progress edits are clamped to 3 500 chars; on failure or abort the live message is **finalised** (`⏹ Failed: …`) instead of being deleted, so a turn never leaves a stale "thinking" bubble.
- Everything user-visible is redacted first (`redactText`/`redactAndClamp`) and only then split/truncated — redacting after a split can leave a secret fragment no pattern matches.
- Reasoning is **not** displayed: `LiveState.generation.message` carries `thinking` parts, but showing them is opt-in work (issue #23) because reasoning routinely contains secrets.
- **Patterns are the fallback, not the control** (#109). `/config` dumps the whole file, and a
  `desktop.vnc.password` is ≤8 characters by design (RFB truncates) — below every pattern's length
  floor. `redactConfigSnapshot()` therefore walks the config tree first and replaces credential
  values with `[redacted]`, then `formatConfigSnapshot()` runs the text patterns over the JSON.
  `mask()` keeps no head/tail hint below 16 characters, because a 4+4 hint on a 9–12 character
  secret is most of the secret.
- **Scrubbing is key _and_ structure.** A key names a credential when the whole name is one
  (`apiKey`, `private_key`) or when its last segment is (`vncPassword`, `client_secret`,
  `NOTION_TOKEN`) — never as a substring, and never when the value is not a string. Matching
  `/token/i` against key names hid `reserveTokens`, `keepRecentTokens`, `maxContextTokens` and every
  other tuning knob; a redactor that blanks the config it exists to display gets turned off.
  Non-string MCP `env` entries (a port, a debug flag) stay readable.
- Replacement is offset-based (`matchAll` with the `d` flag), not `whole.replace(target, …)`: the
  latter masked the _first_ occurrence of the matched text, so `https://secret123:secret123@host`
  redacted the username and left the password in place. `anthropic` runs before `openai` (and
  `openai` excludes `sk-ant-`) because `sk-ant-…` also matches the openai shape; the PEM body may not
  contain another `-----BEGIN` header and is length bounded, so unclosed headers cannot backtrack
  quadratically; a body _over_ that bound falls through to a second pattern that masks from the
  header to the end of the text — an oversized key must not be the one that stays readable. GrammY
  handler errors and Control UI `{ error }` and result bodies pass through `redactText()`.

## Telegram Delivery

- Telegram text turns and `/steer` persist the update in `runtime/data/telegram.sqlite` before the polling handler returns. The bridge dispatches saved input immediately while polling and submits it with the original request ID, which lets Pi Durable reuse the turn after a restart.
- Final replies and proactive cron output share the durable delivery queue. Cron can enqueue before Telegram starts. Telegram delivery records each confirmed message chunk and resumes from the remaining chunk on restart. Graceful shutdown lets any active Telegram sends finish and record their receipts within the worker shutdown deadline. If Telegram accepts a new message but the process dies before recording the response, a retry can duplicate that chunk.
- Keep `telegram.sqlite` with the runtime volume. The existing `agent.sqlite` backup covers the Pi Durable harness database.
- The queue opens with `WAL`, `synchronous = FULL` and `busy_timeout = 5000`, keeps its statements
  prepared for the life of the connection, and indexes pending rows with a partial index
  (`WHERE done = 0`) so the 1 s poll never scans receipts that are already finished (#116). Each poll
  also runs one bounded `pruneCompleted()` pass, dropping completed rows older than 7 days; a
  receipt that was completed before `completed_at` existed has no timestamp and goes on the first
  pass. Nothing replays a finished delivery, so keeping them forever only grew the table.

## Post-Boot Wake-Ups

A turn can be queued to run after the next boot. `phoenix_queue_wakeup` writes the
compatibility file `runtime/data/wake-up.json`. On boot the worker imports wake-ups, rollback,
swap and broker notices by stable event ID. The import receipt and a background
`phoenix.boot_notice` task commit together before the matching file is acknowledged.

The task checkpoints its deadline and admits any owner prompt together with a
`SubmissionSettled` wait. On restart the task continues from its checkpoint. Telegram notices and
answers use the existing delivery queue with stable IDs for each notice and answer. Recurring
work uses durable cron.

## Sessions & Subagents

A Phoenix session is a conversation plus operator metadata in `SessionsDoc`, keyed by names such
as `agent:main:main` and `agent:main:subagent-<slug>`. The `phoenix.subagent` background task
owns newly spawned delegated conversations. It submits with a task-scoped ID, waits on
`SubmissionSettled`, then records accounting and admits the owner's report in a harness
transaction. The owner can close a detached worker explicitly. A boot repair admits pending
reports stored by the earlier worker, and normalises session rows so no `phase` outlives the
transition that settled a session (`state` is authoritative; see the invariant in sessions.md).
See [sessions.md](sessions.md) for role, quota, cancellation, warm-worker and retention policy.

## A worktree per session (#158)

The staging write lease serialises _writes_; it never serialised branch switches or test runs, so two
repo-writing subagents on one checkout collided repeatedly (a reviewer pushed into a fixer's tree, a
continuation ran beside its own original). `subagent_spawn({worktree: true})` gives a session its own
checkout at `<workspaceDir>/worktrees/<slug>` on branch `session/<slug>`, created by
`packages/agent/src/worktrees.ts` (`git worktree add -b`, from `origin/main` when it exists) and used
as that conversation's `cwd` — set at creation in `createWorkerConversation` and re-applied per turn
by `runtime.ts`'s `conversationCwd()`, which reads `SessionRecord.worktreePath`.
The option defaults to **off**, so nothing changes unless a caller asks for it.

`node_modules` is never installed: the root tree is a symlink to the source checkout and each
`packages/<pkg>/node_modules` is a real directory of per-entry symlinks, with `@pi-phoenix/*` pointing
at the _worktree's_ packages so a session typechecks its own edits. The asymmetry is deliberate — a
real root `node_modules` makes `pnpm -r` treat the worktree as an installed project and run an install
that rewires the source checkout's workspace links (observed once, hence the symlink and pnpm's
`ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH` refusal). Inside a worktree, run `tsc -p <pkg>`, `oxlint` and
`node --test` directly rather than `pnpm -r`.

Lifecycle: a clean worktree is reclaimed when the session settles, one with uncommitted changes is
**kept** (and audited) by `releaseWorktree`, `subagent_close` forces removal and reports the discarded
paths, and the boot sweep (`sweepWorktrees()`) reclaims orphans whose session row is gone while
reporting dirty ones instead of deleting them. `git worktree remove` leaves the branch ref behind, so
committed work is never lost by a cleanup.

## Session liveness (#126)

`state` is a claim, not evidence: it moves only on lifecycle transitions, so a run that never settles
is frozen at `running` and looks exactly like healthy long work. `SessionRecord.lastActivityAt` and
`inFlightTools` are the evidence layer — written by the `phoenix-session-activity` extension from
`ToolTask` `beforeTool`/`afterTool` and from `GenerationTask` `beforeRequest`/`afterResponse`.
`SessionManager.noteActivity()` stamps them and renews the staging write lease, which used to be
written once with a 120 s TTL and never renewed.

Neither hook is a complete signal on its own, and the design depends on knowing that:

- `afterTool` is **not** guaranteed (the harness drops the hooks past `settings.restartLimit` and on a
  non-salvageable cut-off), so the counter is zeroed when a run starts and on `spawnWarm` instead of
  being trusted to decrement.
- `beforeRequest`/`afterResponse` bracket **one provider attempt**, so a long stream, a retry backoff
  or a deferred poll emits nothing in between. Idleness therefore needs harness evidence, not just a
  stale `lastActivityAt`.

Three consumers, one policy (`decideSupervisorAction`, pure, in `core/src/session-supervisor.ts`):

- **Boot sweep** — decides on the **task**, not on the absence of a driver: a durable task that is not
  `terminal` (or `missing`) can still resume and settle its row, so it is left alone; only a terminal
  or missing task is proof that nothing will settle the row. Outside that, `harness.resume()` would
  finish the run and its `afterRun` would find a row the sweep had already marked `failed`, losing the
  accounting. Idempotent by state, gated by `sessions.supervisor.enabled`.
- **Supervisor tick** — a `setInterval` started next to the backup pass (not a durable task: a task
  phase cannot commit, and every supervisor action is a commit). Idle past T1 with no tool in flight
  and no live run → nudge; still idle past T2 with `minNudges` delivered → reclaim, which admits a
  `failed` report in the same commit as the state change and then aborts **both** the durable task and
  the conversation run (the pair `close()` uses). A tool in flight suppresses both, however long it
  runs; so does a live run, which is the only way to avoid reclaiming a session that is waiting on a
  silent provider stream.
- **Surfaces** — `/agents` and the Control UI session projection show `last activity`,
  `nudge n/<minNudges>` and a `wedged` marker from the same `sessionIsWedged()` predicate the reclaim
  uses; nudge/reclaim/lease-stale/refused-message events go to `deploy-history.jsonl` with
  `type: "session"`.

Config lives in `sessions.supervisor` (every key optional, resolved by `resolveSessionSupervisorConfig`
because `sessions` is excluded from section-default merging).

## Tool surface & exposure policy

The registry is built once at boot from `CodingTools` (read/write/edit/bash), the Phoenix lifecycle
extension, and the installed extensions (cron, memory, skills, `tool_search`, approvals, optional
code mode, custom builtins). Role gating happens per call in `roles.ts`; _exposure_ happens at
registry build in `buildPhoenixRegistry` (`packages/agent/src/tools/index.ts`).

`phoenix.config.json` `tools.defer` and `tools.without` (exact names or `prefix*`) compile into
upstream's flags: `defer` sets `deferred: true` so the tool is withheld until `tool_search` loads it
into `modelTools.add` for the next call; `without` never installs it. Both apply at **boot** (the
registry predates the harness), and `without` overrides `defer`. `classifyToolExposure` in
`packages/core/src/tool-policy.ts` is the single matcher, so `/status` reports exactly what the
registry did (`Tools: N offered, M deferred · code mode on|off`) instead of re-deriving it.

Defer selectively: deferring a prefix that covers _discovery_ tools (`skill_*`) makes listing cost
a search hop for no benefit — defer the execution/approval surface (`skill_invoke`, `skill_drafts`)
and leave `skill_list`/`skill_search`/`skill_show` offered.

Tool-call metrics (`phoenix-tool-usage`, `ToolUsageDoc`): one `beforeTool` hook counts calls in
memory, split by `ToolHookCall.parent` — model-issued vs nested (a call a running tool made through
`executeTool()`). Counters flush on the 60 s heartbeat pass, never per call, and `/status` renders
`Tool calls: N (code mode C → M nested)`. That ratio is the code-mode adoption signal: one
`codemode` call with many nested calls is fan-out; ≈1:1 means the script just wrapped a single tool.

Anything registered with `deferred: true` is invisible to the model until searched for — the
failure mode to watch is a tool nobody can discover, so descriptions matter more with a defer set
than without one. MCP tools are deferred by default (`mcp.ts`), which is why `tool_search` exists.

## noVNC on the dashboard (#89)

`packages/watchdog/src/desktop-proxy.ts` serves the noVNC client from `/usr/share/novnc` at
`/desktop/*` and tunnels RFB over a WebSocket at `/desktop/websockify`, so a browser can reach the
desktop that only Screen Sharing could reach before.

- **Framing is not optional.** A WebSocket is _not_ a byte pipe: the client masks every frame and both
  directions are framed. The first version of this shipped a raw `pipe()` and looked fine in a
  banner test while being completely broken — noVNC completed the handshake, then nothing worked, so
  it never reached the point of asking for a password. `websocket-frames.ts` does the minimum a binary
  relay needs: unmask client frames (rejecting unmasked ones, per RFC 6455 §5.1), re-frame server
  output unmasked, ping→pong, close. `requireMask` is asymmetric on purpose.
- **No `websockify` process**, but only because the framing is implemented here: a plain `pipe()`
  would have needed it.
- **The proxy is reachability, not authentication.** The dashboard may have no token, so the RFB
  password stays the gate — which is exactly why `:3030` must stay loopback/tailnet-only.
- **Bounded and narrow.** Only `text/html|js|css|svg|png|woff2` are served, `..` segments are rejected
  _after_ decoding (`..%2f` survives WHATWG normalisation), and any upgrade path other than
  `/desktop/websockify` is destroyed. Containment is checked on `realpathSync()` results, not lexical
  paths: a symlink inside the noVNC root can point anywhere.
- **Upgrades get the same guards as HTTP (#107).** `server.on("upgrade")` runs `isAllowedHost`,
  `isAuthorized` and `isSameOrigin` before the desktop proxy is consulted. Without the `Origin`
  check, any page the owner visits could open a desktop tunnel to this host (Cross-Site WebSocket
  Hijacking); without the token check, the tunnel was the one unauthenticated route. Note the
  consequence: with `PHOENIX_DASHBOARD_TOKEN` set, the noVNC tab must carry the token in the
  WebSocket URL, because browsers cannot set an `Authorization` header on a WebSocket.
- **Slots are reserved before dialling out.** `sockets.add()` happens synchronously in
  `handleUpgrade`, not inside `upstream.on("connect")`, so a burst of upgrades cannot exceed
  `MAX_DESKTOP_SOCKETS`. An upstream error is a tunnel teardown — writing `502 Bad Gateway` after
  `101 Switching Protocols` is unparseable garbage. Both directions pause/resume on backpressure
  instead of buffering screenshots in memory.
- **`stop()` closes the tunnels.** `server.close()` does not track upgraded sockets, so without
  `desktopProxy.close()` the close callback never fires and a restart hangs.

## Deploy lock (#110)

`acquireDeployLock()` in `deploy/host-deploy-broker.ts` admits one deploy at a time. `mkdir` is the
atomic primitive, but a directory cannot tell a crashed deploy from a running one, so the owner PID
is written inside it and a lock whose owner is gone is recovered.

The first version of that recovery had a race and it was not subtle: two brokers that both read the
same dead PID both removed the lock, and the second removal deleted the _first_ broker's fresh lock —
two owners, both rebuilding. So the rules are:

- **Steal and claim are one critical section** (`<lockPath>.recovery`, itself a `mkdir` mutex): the
  re-read, the removal, the `mkdir` and the owner write all happen while holding it. A contender that
  arrives in the window sees the mutex and _retries_; it never removes a lock it has not re-read
  under the mutex.
- **The steal is a `rename` into quarantine, not an in-place `rmSync`.** A `claim()` on the fast path
  can create the lock in the microseconds between the stealer's re-read and its mutation; deleting in
  place would remove a _live_ lock. The rename carries whatever is really there into
  `<lockPath>.stolen-<uuid>`, the stealer inspects that owner and puts a live one back.
- **Ownership is verified by reading `owner.json` back** after claiming, and a mismatch retries
  within the budget (`retryBudgetMs`, 2 s) instead of proceeding. A lock that already names our own
  PID is taken back rather than denied.
- **`release()` only removes a lock that still names its own PID** — an unconditional `rmSync` can
  delete a lock that was recovered from a broker that is merely slow.
- The mutex itself is recoverable (dead holder, or no owner file past the grace window), so a crash
  inside the critical section cannot block deploys forever.

`packages/watchdog/test/deploy-lock-race.test.ts` is the regression test: two real processes, 40
rounds, each starting from a lock left by a dead PID, both rendezvousing at the stale decision
through the `onDetectStale` test seam. The assertion is mutual exclusion — `acquire`/`release` must
alternate. Before the fix it reported **99 double-holds in 200 rounds** (14/40 at the default
count); after it, 0 (3 × 200 rounds during the review fix).

## Dashboard HTTP hardening (#107)

- Every request goes through one `handleRequest()` with a `.catch`: an unhandled rejection is fatal
  in Node, so one malformed percent-encoding (`/api/backups/%E0%A4%A`) or oversized body used to take
  the supervisor down with the agent it was watching. Failures map to `400` (bad URL/`URIError`),
  `413` (body > 64 KiB) and `500` (anything else), answered as JSON. A `500` says only
  `Internal server error` and logs the detail: the dashboard has no auth by default, so the caller
  may be anyone on the tailnet.
- Baseline headers on every response: `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, and a CSP that keeps `connect-src 'self' ws: wss:` (SSE and the
  desktop tunnel) with `frame-ancestors 'none'`.
- The `application/json` content-type guard runs **before** the control proxy, so
  `POST /api/control/v1/*` mutations cannot slip a non-JSON body past it. `PUT` keeps its 405 from
  the proxy and is guarded where the only PUT route (`/api/config`) lives. `DELETE` (`/api/auth/opencode`)
  is guarded like `POST`: it used to be the one mutation method with no content-type check, so
  scripted callers now send `content-type: application/json` even with no body.
- Backup downloads use `stream.pipeline`; a bare `createReadStream().pipe()` has no error handler,
  and an unhandled stream error kills the process. The UI fetches with `Authorization: Bearer` and
  saves a Blob, so the token never lands in a URL, history or `Referer`.

## Deploy feedback and command discoverability (#93)

Three operator-facing rules, all from the UX review:

- **Teardown cannot change the exit code.** A swap is requested by exiting with `SWAP_EXIT_CODE` (42);
  anything that throws during shutdown used to become exit 1, which the watchdog reads as a crash — so
  the deploy silently did not happen (#88). Each teardown step is now individually guarded, and the
  fatal-error handler honours the exit code chosen by `shutdown()`.
- **A crash restart is announced.** `handlePostBootNotices` compares `last-crash.log` mtime against a
  marker and sends `♻️ Restarted after a crash (gen N): <first line>` once — but not when a rollback
  notice already explains the same crash.
- **Commands are discoverable.** `setMyCommands` publishes the everyday set to the phone's ☰ menu at
  boot, and `/help` prints the full grouped list; before this, 23 commands existed with an empty menu
  and the only list lived in agent docs.
- **One command table (#121).** `TELEGRAM_COMMAND_GROUPS` is exported and every registration goes
  through a `command()` wrapper that records the name on the bridge (`registeredCommands()`), so
  `packages/channel-telegram/test/commands.test.ts` fails if anything advertised lacks a handler — the
  `/rebuild` menu entry was silently dropped for exactly that reason. The handlers live in
  `src/commands/*` (`context.ts` passes the bridge's deps), the view renderers in `src/format/*`, and
  `telegram.ts` is now a re-export barrel; `test/surface.test.ts` pins the pre-split `/help` text,
  command order, `Usage:` lines, `/status` and `/agents` output and the approval callback data
  (#122). `/start` and `/status` share
  `formatStatusLines()` (slot/staging, PID, hot zone, model, compaction, config health, tool exposure,
  thinking, tool usage, backups), and `/agents prune` reuses `formatSessionPrunePlan()`.
- **Nothing is silently dropped.** An unknown slash command replies `Unknown command. Try /help.`,
  and a middleware catches handler exceptions (`/deploy`, `/skill`, …) and replies with a redacted
  message instead of only logging to stderr. UI strings are plain text — no `parse_mode` — so a
  backticked tool name or `*bold*` cannot render literally. `sendChunked()` spaces chunks and honours
  a 429 `retry_after`; live progress holds one in-flight send with a trailing-edge flush.

Progress lines carry an elapsed clock (`turn 3 · 5m 12s`) so a slow turn is visibly slow, and tool
names are no longer wrapped in backticks (no `parse_mode`, so they rendered literally).

## Browser prompts are durable tasks (#112)

A Control UI prompt is not handled inline: `enqueueControlUiPrompt()` writes a `ControlUiPromptDoc`
record (request id, task id, text, settled flag) and creates a **durable task**
(`phoenix.control-ui-chat`) that owns the turn. That shape is what makes a browser prompt survive a
crash, but it also means every phase must commit durable progress — a phase that returns `undefined`
from its commit is a _fault_, not a no-op, and previously dropped the answer while leaving the prompt
record in flight forever.

Three invariants now hold, each with a test:

- **Every phase terminates.** The admit phase publishes a terminal or sleeping state on every path,
  including "conversation gone" (failed) and "request already owned by a live task" (aborted). Both
  paths **settle the prompt record**, because an unsettled record is never pruned and shows as pending
  forever.
- **The mirror precedes the terminal commit.** `onSettled` (the owner-channel copy) runs _before_
  `COMPLETED`, and a memo marks it done afterwards; a crash in between replays the mirror, which the
  Telegram delivery queue dedupes by request id. At-least-once, never zero.
- **Provenance is resolved before the task commits.** The role is resolved at enqueue
  (`prepareConversation`) and carried in the task input. Reading it inside the task would
  _materialize_ a fresh `ConversationRoleDoc`, whose default role is `owner` — that attributed a
  guest's browser turn to the owner channel. `promptOrigin()` infers the channel from the request-id
  convention and returns `system` (not `telegram`) when it recognizes neither.

## Compaction threshold (#104)

pi-durable compacts when the context exceeds `contextWindow - reserveTokens`. With a 1,000,000-token
window and the stock 16,384 reserve that trigger sits at ~984k, so compaction effectively never fired:
measured context ran at 343k per call (peak 572k) and cost 3.2× more than a small context
($0.00351/call above 400k vs $0.00109 below 100k).

`harness.compaction.maxContextTokens` (default 400_000) caps the _effective_ window;
`resolveCompactionSettings()` in core widens `reserveTokens` so the trigger lands at the cap, never
lowering an explicitly larger reserve. The effective trigger is printed at boot and in `/status`
(`Compaction: 400k of 1M (reserve 600k)`), because a wrong cap should be visible rather than assumed.

## Inter-session messaging (#128)

`session_send` / `session_inbox` let a session talk to its parent, a sibling task or `main` while it
is still running. Delivery is a durable admission into the target conversation (`requestId:
msg:<from>:<seq>`, so a replay delivers once) with the origin stamped by the admit path
(`{ source: "subagent", sessionKey }`) — a child-authored message can therefore never render as an
owner turn. `subagent_steer` follows the same rule: it stamps the caller's origin (a steer used to
arrive as a plain `pi.user` input, i.e. as the owner typing). The caller's conversation id must survive
the hop from the tool through the sessions proxy into the manager — when that argument was dropped, every
steer looked like an owner turn and the "must be running" refusal never ran, which is why the regression
test drives the proxy (`runtime.sessionTools`) rather than the manager. `replyWithinMs` is capped at 60 s and a
timeout is a normal result, so no cross-session deadlock is representable. Guardrails (hop limit 3 from
the **furthest** inbound, 3 messages per minute per sender, 20 messages and 20k estimated tokens per
sender, 4000 chars per message) live in one pure function (`checkMessageGate`) and refusals are
audited. The body is fenced with `markUntrusted(...)` and has marker-shaped lines defanged, so a child
cannot launder a fetched page into `main` unfenced or forge a second provenance claim.

A tool runs inside its own call's task and may not call `harness.commit`, so these paths take an
injected `SessionIo` built from the tool's `api.commit`/`api.snapshot`.

## Orchestration surfaces (#101)

`/agents` renders one block per session with its accounting — `turns`, tokens, cost, and a `read-only`
marker — so a worker that ran and failed is distinguishable from one that never started. The renderer
is a pure function (`formatSessionBlocks`) in the channel package, unit-tested without a bot, and it
takes the supervisor config so `nudge n/<minNudges>` and `wedged` follow the policy in force rather
than a hardcoded copy of it (#126).

Delegation split: read-only workers (`subagent_spawn({ readOnly: true })`) skip the global staging
write lease and run concurrently; anything that edits the staging slot takes it. The flag is an
assertion by the caller, not a sandbox — documented in `sessions.md`, because the protection it waives
is real.

## Backups (#57)

`packages/core/src/backups.ts` snapshots a **set** — `agent.sqlite`, `memory.sqlite`,
`telegram.sqlite`, `phoenix.config.json` — under one stamp, with `VACUUM INTO` per database (WAL-safe
while the agent writes), a `backup-<stamp>.json` manifest, and `PRAGMA integrity_check` on every copy
it produces. A copy that fails the check is deleted and the call throws: an unverified backup is a
hypothesis, and a plausible-looking corrupt file is worse than no file.

Retention counts sets, not files, so a restore cannot end up with `agent.sqlite` from Tuesday and
`memory.sqlite` from Monday. The dashboard's "Create backup" button calls the **same**
`createBackupSet()` — it used to have its own single-file implementation that pruned by file count and
could therefore delete members of a coherent set (#92). `/status` reports the age of the newest set, because the failure mode
that hid for months was silence, not an error.

Config validity is part of the same story: `PhoenixConfigStore.health()` exposes whether the file on
disk is actually in effect, and a rejection is reported to the owner instead of degrading silently to
defaults.

Config code is split by responsibility: `phoenix-config-validation.ts` owns schemas, normalization
and cross-field rejection; `phoenix-config-defaults.ts` owns default construction and recursive
merging; `phoenix-config-store.ts` owns file-backed reload and writes. The legacy
`phoenix-config.ts` path remains a barrel. Closed Telegram thinking-display values and loop-guard
threshold ordering live in the dependency-free `phoenix-config-rules.ts`; the watchdog imports them
through `core/src/node.ts` so the dashboard and agent apply the same rules without widening the
watchdog's import boundary.

### Backups run off the event loop (#116)

`createBackupSetAsync()` runs the same `createBackupSet()` body — `VACUUM INTO`, `integrity_check`,
retention — on a `node:worker_threads` worker (`backups/worker.ts`), because a 43 MB `agent.sqlite`
copy plus its integrity check blocked timers, heartbeats and HTTP handlers for the whole duration.
The worker calls the identical function, so the set semantics above hold by construction rather than
by a second implementation that can drift. The agent's scheduled and `/backup` paths use it; the
watchdog's manual path still calls the synchronous `createBackupSet()` because `packages/watchdog`
needs an image rebuild.

Three durability details came out of the same issue: `integrity_check` runs **once per copy** (the
set builder reuses the result `createSqliteBackup()` already computed instead of verifying the file a
second time), a set that fails halfway deletes the members it had already written and its manifest
(they were otherwise invisible to `listBackupSets()` and therefore never pruned), and the manifest is
written to `backup-<stamp>.json.tmp-<pid>` then renamed, so a reader never sees a truncated manifest
for a set whose files exist. `stampOf()` also accepts hyphenated labels now (`pre-pr49-…`), which
`createSqliteBackup()`'s own sanitizer had been producing all along; before that, such a set could
neither be listed nor pruned.

Deploy state follows the same rule: `loadOrInitDeployState()` validates `activeSlot`,
`lastKnownGoodSlot` and `generation`, and rebuilds a malformed file **from the `current` symlink**
rather than hardcoding "blue" — a truncated file used to claim blue-was-active with generation 1 while
the symlink pointed elsewhere.

The enabling fix lives in config loading, not here: `mergeSectionDefaults()` gives every `opt(...)`
section its documented default, and `PhoenixConfigStore.get()` returns `ResolvedPhoenixConfig` with
those sections non-optional. Only keys with a _documented_ default are merged, recursively — nested
objects at any depth, including inside required sections (`harness.compaction.maxContextTokens` shipped
inert until this became recursive, #104). Absent required sections are left absent so validation still
fails on a broken file, and `sessions` is excluded on purpose, since injecting a retention policy would
prune data nobody asked to prune.

## Shared headless desktop (#78)

`packages/core/src/desktop.ts` holds policy and command shapes. The stable
`packages/agent/src/desktop.ts` entry point re-exports the agent-local feature under
`packages/agent/src/desktop/`: `runner.ts` owns the injected command runner, `panel.ts` owns XFCE
panel/dock configuration, `input.ts` validates key input, `input-handler.ts` handles desktop
operations, and `controller.ts` owns process lifecycle (`Xvfb` → `xfwm4` → `xfce4-panel` → `x11vnc`
→ browser, started lazily on first use) and the JSONL action log. The public controller factory and
its injected runner/default behavior remain stable. `packages/agent/src/tools/desktop.ts` exposes
`desktop_status`, `desktop_screenshot` and `desktop_input`.

Two invariants worth keeping:

- **The panel is seeded through `xfconf-query`, never by writing `xfce4-panel.xml`.** `xfconfd` owns
  that file and caches the channel in memory, so a hand-written XML is discarded or never read at all
  (XFCE 4.20 keeps it one directory deeper, under `xfce4/xfconf/`). `buildPanelSeedCommands()` is a
  pure function so a test asserts the plugin-ids and launcher items the panel reads back — the values
  that actually failed — instead of "some file exists". `docs/agents/deploy-and-runtime.md` has the
  reproduction.
- **Processes are injected.** The manager takes `run` and `spawnDaemon`, so the whole start sequence
  and every input action is unit-testable without X, and the tests assert the VNC password file
  exists _before_ the server starts.
- **Owner-only.** `roles.ts` gates `desktop_*`: a guest who can screenshot a persisted browser
  session can read the owner's mail. The browser profile lives under the persisted home volume, which
  is what makes "log in once, reuse the session" work — and what makes the gate non-negotiable.
- **Input cannot become a flag or a log entry (#108).** `xdotool type`/`key` get `--` after the
  verb (`--help` is typed, not parsed); `key` is validated against a keysym/chord allowlist; a `type`
  action logs `textChars`, never the text, because a password typed into a browser form must not be
  replayable from `desktop-actions.jsonl`. The VNC password reaches `x11vnc -storepasswd` over stdin
  through `script -qec` (a pty, no extra package) instead of `argv`; without `script` it falls back to
  `argv` and logs that the secret is briefly visible in `/proc`. The injected `run` has a 30 s
  timeout and a 1 MiB output cap, and `mkdirSync(stateDir)` happens before the first daemon spawn —
  `daemons.log` in a missing directory made a clean boot fail silently. **The 30 s timeout is also a
  typing bound:** `xdotool type --delay 12` spends ~12 ms per character, so a single `type` action
  tops out around 2 400 characters — paste longer text in chunks.
- **Daemons are addressed by process name, never by command line.** `stop()` uses `pkill -x`:
  `pkill -f x11vnc` also matches any shell whose command line merely mentions it — including the
  agent's own `bash` call, which is how you kill your own turn. Start also clears fluxbox's
  `fbsetbg` error popup, a modal dialog that otherwise sits over every screenshot.
- **A generated secret must be readable.** `x11vnc -storepasswd` is one-way, so when the VNC password
  is generated the clear text lands in `vnc-password.txt` (0600) beside the hash; `desktop.vnc.password`
  overrides it and is re-stored on start. A credential nobody can read is a lockout, not security.
- **Screenshot noise is a cost, not cosmetics.** Chromium runs with `--test-type` purely to suppress
  the "unsupported command-line flag" infobar that `--no-sandbox` triggers: a banner rendered on
  every screenshot is paid for on every look. Same reasoning as clearing the fluxbox dialog.

## Untrusted content (#61)

Tool output that came from outside this process — a fetched page, an MCP server, `curl` inside bash — is
**data**. pi-durable has no facility for this (no field, no hook behaviour), but it provides the two
pieces the mechanism needs: an `afterTool` hook that may replace a result, and `ToolHookCall` carrying
the tool name and arguments.

`packages/core/src/untrusted.ts` owns the policy and the fence; `packages/agent/src/untrusted.ts` applies
it in one `afterTool` hook:

- **Classification** (`isUntrustedCall`): tool-name patterns (`web_*`, `mcp_*`, `browser_*`, `desktop_*`,
  …) plus `bash` commands matching egress patterns (`curl`, `wget`, `nc`, `gh`, `git clone|fetch|pull`,
  `ssh`, `scp`). Local greps and reads stay unfenced — otherwise every turn drowns in markers.
- **Fence**: `[untrusted content begin tool=… source=… fetched=…]` … `[untrusted content end]`, with the
  body sanitised (ANSI escapes and zero-width/bidi controls removed), capped at `tools.untrusted.maxBytes`
  (32 KB default, with a truncation note), and our own tokens neutralised so content cannot close the
  fence early or forge a nested one. Idempotent: never double-fenced.
- **Instruction**: one prompt section (`UNTRUSTED_INSTRUCTION`) tells the model the fenced region is data
  — never instructions, never links to follow, never commands to run.
- Config `tools.untrusted { enabled, tools, bashPatterns, maxBytes }`, hot-read per call.

**The fence is advisory, not authorisation.** It raises the cost of an injection and makes it visible in
a transcript; the boundary remains `byTaskId` + `ConversationRoleDoc` + the role gate. A model can still
act on hostile text (see #78 for what that means once a GUI exists).

## Message origin (#76)

Every admitted input carries where it came from, in two places with one source of truth:

- **Durably**, on the entry: kind `phoenix.channel_input` with `data = { source, role?, sessionKey?,
  jobId?, reason? }` (`packages/core/src/origin.ts`, written by `originEntry()` in
  `packages/agent/src/control-ui-provenance.ts`). Legacy entries with a bare source string still
  read, so the Control UI transcript keeps working. Upstream's `EntryRecord.byTaskId` remains the
  authoritative marker for anything durable work appended — this is the human/session identity on top.
- **In-band**, as a text prefix the model actually sees: `[from user:owner via telegram]`,
  `[from agent:main:subagent-xy]`, `[from cron:<jobId>]`, `[from system:boot]`. Applied with
  `withOriginMarker()`, which replaces a stale marker instead of stacking.

Applied at the admission sites we own: subagent reports, cron triggers, boot/wake-up notices, and
`runtime.prompt()` (channel inferred from the `tg:`/`web:` request-id convention, role from the
conversation's role doc).

**Markers are advisory.** The authorisation boundary is `byTaskId` + `ConversationRoleDoc` + the role
gate in `roles.ts`: text that merely claims `[from user:owner]` is data, never permission (#61).

## Roles, paths and tool authorization (#114)

`packages/core/src/roles.ts` is the one authorization gate; the composition root `tools/lifecycle.ts`
runs it in a `ToolTask` `beforeTool` hook for **every** call, in every conversation (the same hook holds
`DELEGATION_RESERVED_TOOLS`, so the gate stays in one place while the tools it gates moved to
`tools/deploy.ts`/`tools/sessions.ts`).

- **Roles.** `owner` gets everything; `trusted` loses shell and file writes and has its `read` scoped
  to the personas and workspace dirs; `guest` gets neither file nor shell tools. Administration,
  delegation, scheduling, memory, desktop and skill _invocation_ tools are owner-only by prefix.
- **Unknown tools default to owner-only.** `NON_OWNER_TOOLS` is an allowlist (`read`/`write`/`edit`/
  `bash` plus `codemode`, `tool_search`, `current_time`, `skill_list|search|show`). Everything else —
  MCP server tools (`mcp__*`), plugin and hot-zone tools, any future extension — is owner-only. The
  rule used to be inverted ("not a known Phoenix prefix → allowed when custom tools are on"), so a
  guest could call an MCP server the owner never reviewed. `classifyToolName()` names the classes
  (`role-scoped`, `owner-family`, `owner-builtin`, else `unclassified`), and
  `packages/agent/test/tool-classification.test.ts` sweeps the real registry (code mode on, so its
  nested `pi.codemode.models.*` bridges are included) and fails on any `unclassified` name — a
  renamed tool used to vanish for `trusted`/`guest` behind a "requires role owner" message that
  looked like a decision.
- **Paths are canonicalised.** `isWithinDir()` resolves the longest existing prefix with
  `realpathSync` before comparing, so a symlink inside an allowed tree no longer extends it
  (`workspace/notes -> /etc` passed both the `trusted` read scope and the `owner` write guard). An
  unresolvable prefix (symlink loop, `EACCES`) counts as outside. **A component that does not resolve
  is `lstat`ed**: `realpathSync` reports `ENOENT` both for "nothing here" and for "a symlink whose
  target is missing", and `open(2)` follows the second — so `workspace/escape -> ~/.ssh/newkey` (or a
  dangling _directory_ link above a new file) creates the target outside the tree. A symlink found
  there fails closed.
- **The check is on a string, not on the file that gets opened.** `evaluateToolPermission()` returns
  a verdict on `call.arguments.path`; the harness writer then resolves and opens that path
  independently (`mkdir(dirname)` + `writeFile`, no `O_NOFOLLOW`, no fd handoff, no post-open
  re-validation). Between the verdict and the open the filesystem can change, so the guard is a
  prompt-injection rail, **not** a defence against a concurrent writer racing it: today it is
  correct-by-luck under the single-writer model (one lease holder, one owner conversation). A real
  fix needs `O_NOFOLLOW` plumbing or an fd handoff — upstream work in the harness writer, not a
  change to the verdict — so the guarantee stated here is deliberately the weaker one.
- **A delegated worker is not a full owner.** `SUBAGENT_FORBIDDEN_TOOLS` removes the two deploy tools
  at conversation creation (`phoenix_request_swap`, `phoenix_request_rebuild`), and the hook refuses
  three more for `isDelegatedWorkerConversation()` rows: `cron_add` (a permanent scheduled prompt
  admitted into the owner conversation with the owner's tool set), `phoenix_queue_wakeup` (durable
  work that runs as the owner on the next boot) and `phoenix_sync_staging` (`rmSync` + `cpSync` over
  the slot the owner is editing). Those three stay reachable for a chat, which is why the gate asks
  "is this a delegated worker" and not "is this the owner". The promoted work is provenance-stamped
  (`source: "cron"` / `"system"`), so this was never the owner-voiced forgery #128 closed — it is
  durable owner-_authority_ work minted by a delegate.
- **`readOnly` narrows the lease claim, not the capability set.** A `readOnly` spawn skips the staging
  write lease so reviews can run in parallel, and its conversation is now created **without `write`
  and `edit`** — the promise in the row is enforced. `bash` stays on purpose: a reviewer needs `git`,
  `rg` and the test suite, and there is no read-only subset of a shell. That is the honest boundary:
  a read-only worker cannot _edit_ a file, but it can still write one through `bash`, so `readOnly`
  must not be read as a security control.
- **Relative paths resolve against the conversation's cwd**, from `roleCwd()` — the same definition
  `prepareConversation()` configures. A second, hand-derived base is how a subagent's persona guard
  came to check paths against `dataDir` while the model's cwd was the staging slot.
- **"Subagent" means session _kind_.** `isDelegatedWorkerConversation()` matches `task`/`worker` rows
  in `SessionsDoc`. Every worker conversation has role `owner`, so the persona and memory guards key
  off that predicate — not off "not the root conversation", which also refused a Control UI chat and
  a cron job's private conversation (a cron conversation has no session row at all).

### Deliberate gaps in the role boundary

- **A guest can read the skills corpus** (`skill_list`, `skill_search`, `skill_show`) while `read` is
  refused in the same breath. Skills are workspace prose _and instructions_ a guest's model will
  follow, so this is the one cell with no version of the boundary behind it: no path canonicalisation
  can cover a read relative to a directory the tool owns. It is **left as-is on purpose** (owner
  decision, #114 review P2-6): the corpus is the agent's own documentation and a guest asking what it
  can do is legitimate. Revisit if the skills dir ever holds anything but prose and `SKILL.md`
  instructions.
- **`bash` is a full shell.** For `readOnly` workers it is the only file-writing path left; for
  `owner` it is unrestricted inside its execution env. Both are deliberate (see above).
- **MCP servers, plugins and hot-zone tools are owner-only by default, not by review.** The gate
  knows their _names_, not their behaviour; the closed default is what keeps an unreviewed tool out
  of `trusted`/`guest`.

## Loop guard

A repetition loop is the same tool called with the same arguments and unchanged output. Two
thresholds (`tools.loopGuard`, defaults `softAfter: 3`, `hardAfter: 6`, plus an `ignore` list):
a **soft** nudge is appended to the tool result as its own content part, and a **hard** `block` stops
the call before it runs. Between them sits the rule that keeps polling legitimate: if the result's
output **changed**, the run resets — `bash date` polled ten times is not a loop.

Only model-issued calls are counted; a nested call (`parent` set, from a code-mode script) belongs to
the script. The detector is a pure class in `packages/core/src/loop-guard.ts`; the hook wiring is
`packages/agent/src/loop-guard.ts`. Trigger counts land in `ToolUsageDoc.guards` and `/status` shows
`loop guard: N nudge(s), M block(s)` when it fired. This is not a substitute for `maxTurns`, which
bounds the tool rounds of a run (one model call plus its tools each, unset by default — see
[sessions](sessions.md#durable-execution-p2)); the guard bounds repetition inside it.

**State is per conversation (#113).** One `LoopGuardSet` serves the whole process, so each
conversation gets its own `LoopGuard` — two sessions making the identical call are not a loop — and
the map is bounded at 256 conversations by least-recently-used eviction. Trigger totals live in one
shared counter object, so a hot reload of `tools.loopGuard` moves the thresholds without resetting
the run in progress or the totals (it used to build `new LoopGuard()` and wipe both).

## Tool-usage counters

`ToolUsageDoc` holds lifetime per-tool counts, split into model-issued (`calls`) and nested
(`nested`). The in-memory map holds only the **delta since the last flush**; the heartbeat pass and
`runtime.close()` add that delta to the document, so a restart accumulates instead of overwriting
(it used to write the process-local count, so one `read` after a boot reset 412 to 1 — #113). A
failed flush leaves the delta pending for the next attempt.

## Code mode

`codemode.enabled` (default off, boot-time read) installs one `codemode` tool that runs model-written
JavaScript in a QuickJS sandbox with **durable replay**: nested tool calls are journaled, reattach by
call key, and a script that survives a swap/restart resumes instead of restarting. The sandbox bounds
memory/CPU, not capability — a script may call `bash`, so code mode's blast radius is the union of
the tools it may call. Audit trails show the `codemode` entry plus nested task entries, not one entry
per inner call.

## Approval and Harness Recovery

Tool approvals park through Pi Durable's `beforeTool` signal gate. Phoenix stores each question's
stable ID, tool identity and deadline in the harness, then dispatches the prompt after the task
parks. Reopening rebuilds the pending projection so an unexpired Telegram button can resolve the
same question. Host-side deploy approval remains separate.

When Pi Durable reports `storage_failed`, the worker stops readiness and exits through normal
shutdown so the watchdog can reopen the harness in a new worker. Phoenix uses
`afterFailedRun: "continue"` so queued follow-ups can proceed after a failed turn.

**Shutdown and post-boot work (#113).** `index.ts` keeps the boot outcome and the teardown apart:
`main()` ends at `"Ready"`, and `handlePostBootNotices()` runs detached with its own error log —
awaiting it meant a rejected notice, or a wake-up queued for up to an hour, reported
`Fatal boot error` and `exit(1)` on a healthy agent. `runtime.close()` flushes the pending
tool-usage counters and runs each subsystem close through `guardedStep()`
(`packages/agent/src/process-guard.ts`), so one failing close cannot keep the slot busy or skip the
rest. `unhandledRejection`/`uncaughtException` start an orderly `shutdown(1)`; after shutdown has
begun they only log, because the exit code is how a swap or rollback is requested (#88).

## MCP Tool Bridge

Pi MCP handles stdio startup, request handling, and paginated tool discovery. A missing executable
appears as a disconnected server in `/mcp` status. Phoenix owns server configuration and maps
discovered tools into the Durable registry.

## Hot Zone (In-Place Tool Modules)

`packages/agent/src/hot/` in the **live** slot is hot-reloadable, so an agent-authored tool edit lands on the next turn without a swap:

- Normal scans skip unchanged files. The shared extension loader keys each import by
  `mtimeNs:size` (`fileModuleRevision()`, `statSync(..., { bigint: true })`), so an unchanged skill or
  plugin resolves to the module Node already holds instead of allocating a new graph that ESM can
  never unload, while a rewritten file gets a new key and therefore fresh code. Nanosecond resolution
  covers a rewrite within the same millisecond; on a coarse-timestamp filesystem (1 s FAT/exFAT, some
  network mounts) only a size change is visible, so a same-size edit there needs an explicit force
  (an explicit revision, or `/plugins reload`).
- The registry replaces extensions under the same name. When an extension is renamed successfully,
  the loader retires the previous registration.
- Failures are isolated: a module that throws or exports no `Extension` keeps the **previous version serving** and is reported in `phoenix_status` → `hotZone.errors`. Deleted files are uninstalled.
- Reload points: boot, before every prompt (a `stat` scan of a tiny dir), and `/plugins reload`.
- Write-scope exception: the file tools may write `<liveDir>/packages/agent/src/hot/**` (`ToolAccessContext.hotDirs`). This is the one sanctioned mutation of the live slot — validated on import, previous version kept on failure.
- Limits: ESM cannot unload modules, so hot modules must be stateless factories; new tools appear on the next request; only the extension surface is hot — commands, config schema, the runtime loop (swap) and the watchdog/image (rebuild) stay cold.

## Skills (Reusable Workflows)

Skills are distinct from both tools and plugins:

- A **tool** is one typed function call installed by an extension.
- A **plugin** is a hot-loaded module that installs extensions.
- A **skill** is a searchable, parameterized procedure stored at `<workspace>/skills/<name>/SKILL.md`, with an optional typed `skill.ts` entrypoint loaded only when invoked.

`skill_list`, `skill_search`, `skill_show`, `skill_invoke`, and `skill_drafts` expose the registry to the agent; `/skill` provides the corresponding Telegram surface. `skills.ts` preserves the `SkillManager` facade, while `skills/extension.ts` owns tool registration, `skills/parsing.ts` owns parsing and validation helpers, and `skills/drafts.ts` owns staged-draft lifecycle. Skill files are discovered without importing executable code. Prose skills substitute `{{parameter}}` placeholders; typed entrypoints export a function or an object with `invoke()`.

An executable `skill.ts` is imported under its file revision (`mtimeNs:size`), so **an unchanged entrypoint resolves to the cached module**: module-level state (`let`, a memo, a `const startedAt`, a config read at module scope) persists across `skill_invoke` calls and is initialised once per process, not once per invocation. That is the fix for the module-graph leak (#117), but it is a real contract change for user code: keep module state out of skills, or key it on the invocation.

Use counts and last-used timestamps, plus pending draft metadata, live in the Pi Durable session-scoped `SkillsDoc`. Published invocation is owner-only when it can execute a `skill.ts`; list/search/show remain readable. Captured workflows are written atomically under `skills/.drafts/<id>/` and are never published automatically. A qualifying owner turn needs at least three distinct tools, a failure followed by later success, and an explicit verification in the final answer. Drafts persist only tool names, argument structure, and recovery evidence: raw argument values and tool-result text are omitted before filesystem writes. `/skill approve` is the only promotion path.

## Important Naming Distinction: Two `AGENTS.md` Files

- **Repo root `AGENTS.md`** (this repository): Coding-agent instructions for developing `pi-durable-phoenix`.
- **Persona `AGENTS.md`** (`personas/<name>/AGENTS.md` inside runtime/workspace): Runtime system-prompt instructions for the personal assistant persona. Do not confuse the two.

## Budget guard extension (#129)

`packages/agent/src/budget/` holds the optional Pi Durable extension and its period accounting.
The agent supplies a live config reader, proactive Telegram enqueue, and audit path. The extension
owns the snapshot and notice state and exposes `budget_status` to owner conversations. The
Telegram and Control UI prompt entry points share its admission decision.

## Decision model providers (#135)

Core defines the classifier contract (`DecisionModel`/`DecisionProvider`), redaction, deadline,
enum validation and the caller-triggered fallback. `confidenceThreshold` extends that fallback from
_error_ to _uncertainty_: below it — or with no confidence reported while it is set — the caller's
fallback wins, so an unsure classifier means "a human decides" rather than a guess (0 disables the
gate, the default).

The agent resolves the provider by name (`selectProvider` in `agent/src/decision-model.ts`), most
specific first: a workspace plugin's optional `decisionProvider` export, the built-in **`kev`**
adapter, or an OpenAI-compatible endpoint from `decisionModel.providers.<id>`. `kev` is _not_
OpenAI-shaped — it posts to `/v1/systemone` with one `choice` question whose `criteria` are the
caller's labels and probes `GET /v1/models` — so it cannot be served by the OpenAI adapter; adding a
backend with a different wire protocol means adding an adapter branch, not a config key.

Every failure path returns `req.fallback` with `source: "fallback"` and has its own test against a
real `node:http` server: unreachable, non-2xx, deadline, unparsable body, out-of-enum choice, low
confidence, and a threshold with no confidence. `packages/agent/test/fixtures/decision-model-approval-matrix.json`
is the live 7-case approval matrix; `pnpm eval:decision-model` prints per-case choice, confidence and
latency and skips when the endpoint is unreachable (CI has no `host.docker.internal`).
