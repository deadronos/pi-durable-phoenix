# Dashboard Architecture

The watchdog dashboard is the operator control surface. Package responsibilities remain summarized in [architecture.md](architecture.md#workspace-packages); deployment and slot mechanics are in [deployment-architecture.md](deployment-architecture.md).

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
- **`ui/client/views/sessions.js` and `sessions-render.js`** — `sessions.js` owns debounced (150 ms) search, session selection, page history, request cancellation, and SSE reconnect state; `sessions-render.js` owns snapshot/page/live validation, field-by-field snapshot comparison, liveness formatting, and details/live/transcript rendering. Snapshot and transcript updates are compared field by field instead of with `JSON.stringify`, so an unchanged SSE event neither allocates nor rebuilds the DOM (#118, #222).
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

The operational endpoints — `/healthz`, `/api/status`, `/api/events` (SSE), `/api/usage`, `/api/audit`, `/api/backups` (+ `GET /api/backups/:name`), `/api/auth/opencode` (+ `POST /api/auth/opencode/cli`), `/api/config`, and `/api/actions/*` (`swap`, `restart`, `rollback`, `backup`) — are served by modular route handlers under `packages/watchdog/src/dashboard-routes/` (`status-events.ts`, `operations.ts`, `credentials-config.ts`, `backup-audit.ts`, `types.ts`). The browser consumes these exact APIs; the shell simply organizes their display.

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

A session row carries `continuable` (#141) alongside `wedged`: `true` means a `failed` or `interrupted` row (e.g., stopped at its tool-round cap or boot-swept across a restart) can be resumed via `subagent_continue` on the same context (`sessionIsContinuable()`). A refused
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

Control UI read projections are split by responsibility: `control-ui/transcript.ts` owns transcript
paging and cursor generation, `control-ui/session-projection.ts` owns session/snapshot shaping,
`control-ui/live.ts` owns live activity and approval projections, and `control-ui/session-keys.ts`
owns public-key aliasing. `control-ui/projection.ts` resolves the selected key to a durable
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
- **Bounded and narrow.** Only `.html|.js|.mjs|.css|.svg|.png|.ico|.json|.woff2|.woff|.ttf` are served, `..` segments are rejected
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
- The dashboard checks authentication and mutation origin before dispatching to the control proxy.
  The proxy returns `404` for unknown routes and `405` with the route's `Allow` header for
  unsupported methods. It requires `application/json` on allowed POST requests before reading the
  body or forwarding the request (#264). Dashboard POST and DELETE requests outside the control
  proxy and `PUT /api/config` use the same content-type guard. Scripted callers send the header
  for `DELETE /api/auth/opencode` even with no body.
- Backup downloads use `stream.pipeline`; a bare `createReadStream().pipe()` has no error handler,
  and an unhandled stream error kills the process. The UI fetches with `Authorization: Bearer` and
  saves a Blob, so the token never lands in a URL, history or `Referer`.
