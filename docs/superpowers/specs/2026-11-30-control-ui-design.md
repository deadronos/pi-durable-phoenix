# Phoenix Control UI Design

## Intent

Replace the single-page Watchdog Dashboard with a calm, durable operator shell that combines
runtime control, session visibility, and conversation without turning Phoenix into a copy of
OpenClaw.

The design should feel familiar to an OpenClaw user—persistent navigation, a session list, a
focused conversation workspace, and an optional inspector—but Phoenix remains recognizable
through its Blue/Green slots, watchdog recovery, runtime configuration, backups, and explicit
operator actions.

## Goals

- Provide one product surface for Overview, Sessions, Automations, Runtime, and Settings.
- Keep health, active slot, heartbeat, usage, and attention items visible from the default view.
- Support independently collapsible primary navigation, workspace/session rail, runtime
  inspector, and overview panels.
- Offer Expanded, Compact, and Focus modes without reloading the page or losing state.
- Make Ember, Bone, and Graphite themes first-class, persisted browser preferences.
- Keep chat behavior configurable with safe, useful defaults.
- Let web chat and the owner Telegram channel operate on the same Phoenix conversation when the
  shared scope is selected.
- Preserve all existing watchdog authentication, host allowlist, same-origin mutation checks,
  SSE updates, backup, configuration, and operator action behavior.
- Work on desktop and narrow viewports with keyboard navigation and reduced-motion support.

## Non-goals

- Embedding or vendoring OpenClaw's Control UI.
- Replacing Telegram as a transport or changing Phoenix session durability semantics.
- Showing model reasoning by default.
- Adding a general plugin or widget marketplace in the first implementation.
- Combining this work with a second frontend framework or build pipeline.

## Anti-goals

- A visually rich interface that hides whether the agent is healthy, restarting, or stale.
- Destructive actions that become easier to trigger than the current confirmation flow.
- A chat composer that accepts text without a durable Phoenix admission path.
- Polling a Pi Durable database from the browser or directly from watchdog code.
- A second session store, queue, or lifecycle model parallel to Pi Durable.

## Constraints

- `packages/watchdog` must remain dependent only on Node built-ins so recovery is independent of
  package installation in the active slot.
- The existing dashboard is rendered by `renderDashboardHtml()` and served from
  `packages/watchdog/src/dashboard.ts`; there is currently no frontend build step.
- Current APIs expose watchdog state, SSE events, runtime configuration, OpenCode auth, usage,
  audit events, and backups. They do not yet expose sessions, transcript history, or prompt
  admission.
- Phoenix sessions already live in Pi Durable `SessionsDoc` and are managed by `SessionManager`;
  the control UI must read and mutate that state through an explicit agent boundary.
- Operator mutations must retain bearer-token authentication, same-origin checks, explicit
  confirmations, and request-body validation.
- Reasoning display remains opt-in policy, while generated reasoning is controlled separately by
  the model configuration.
- Redaction remains a channel/presentation concern. Browser output must pass through the same
  redaction rules used for Telegram-visible text.
- Shared Main is a channel projection of one durable conversation, not a separate browser session.
  Independent sessions remain available when work should not join the main thread.

## Approaches

### 1. Reuse the local OpenClaw Control UI

The first concept is to copy or embed OpenClaw's Vite/Solid control shell and adapt its pages.

This would provide mature navigation quickly, but it would also pull in a large application,
Gateway WebSocket protocol, Solid build graph, extension system, and assumptions that do not map
to Phoenix's watchdog architecture. It would make the recovery process depend on a frontend
toolchain and blur ownership of sessions and transport.

Rejected.

### 2. Add a standalone React or Solid app

The second concept is a proper compiled SPA in a new package with a modern component system.

This has the cleanest long-term component boundaries, but it adds a build artifact, deployment
sync requirements, and package dependencies to a zero-dependency watchdog. Phoenix's current UI
surface is small enough that this cost is not justified yet.

Rejected for the first implementation; reconsider only if the UI grows a plugin or extension
ecosystem.

### 3. Evolve the dependency-free watchdog UI into a control shell

Keep the existing native TypeScript/HTML/CSS/JavaScript delivery model, refactor the renderer into
clear shell, view, and client modules, and preserve the existing HTTP/SSE contract. Add a small
loopback-only agent adapter later for session transcript and prompt operations.

This is the selected approach. It matches Phoenix's recovery architecture, avoids a new artifact
pipeline, and allows a complete operational redesign before chat transport is introduced.

## Product shape

The selected hybrid shell has four persistent columns when expanded:

1. A 72 px primary rail for Overview, Chat, Sessions, Automations, Runtime, and Settings.
2. A 220 px contextual rail for recent sessions, runtime sections, or saved views.
3. The main workspace for the selected page.
4. A 250 px runtime inspector with session state, chat preferences, model, tools, and operator
   actions.

The top bar contains the global collapse controls, command/search entry point, connection health,
and theme control. Users can collapse each side region independently.

Three workspace modes are persisted per browser:

- **Expanded:** all navigation and inspector surfaces visible. This is the first-run default.
- **Compact:** primary rail remains; contextual rail and inspector are dismissed and restored from
  the top bar.
- **Focus:** all shell chrome is hidden except the minimal restore controls. This is the default
  when opening a full conversation from the chat workspace.

Overview panels are independently collapsible. The default Overview shows runtime pulse, attention
items, recent sessions, token usage, slots, backups, audit events, and recovery readiness.

On narrow viewports, the primary rail becomes a bottom or drawer navigation, the contextual rail
becomes a modal sheet, and the inspector is an on-demand sheet. No panel is permanently offscreen.

## Information architecture

- **Overview:** current health, slot topology, runtime pulse, usage, attention, recent audit
  events, backups, and short operator actions.
- **Chat:** session list, transcript, durable composer, tool activity summary, model and reasoning
  controls, and selected-session state.
- **Sessions:** searchable Phoenix sessions, parent/worker relationship, task state, budget and
  usage, summary, failure reason, archive/steer/cancel actions as supported by the existing
  manager.
- **Automations:** cron, heartbeat, wake-ups, boot notices, and durable background work.
- **Runtime:** Blue/Green slots, logs, crash details, OpenCode auth/model setup, raw config editor,
  backups, deploy audit, swap/restart/rollback.
- **Settings:** appearance, layout mode, chat behavior, notification preferences, and redaction-safe
  display policy.

## Visual system

- Typography uses the system sans-serif stack. Code and logs use the existing system monospace
  stack.
- The default Ember theme uses a warm orange accent, neutral charcoal surfaces, muted labels, and
  green/amber/red semantic status colors.
- Bone is the light theme. Graphite is a low-chroma dark alternative.
- Status never relies on color alone; every state includes a label and icon or text marker.
- Cards are reserved for independent state surfaces. Dense lists use separators instead of nested
  cards.
- Motion is limited to surface collapse, view transition, status arrival, and tactile press
  feedback. All motion respects `prefers-reduced-motion`.

## Chat behavior

Chat is disabled until the loopback agent adapter reports capability and readiness. The empty and
error states explain the missing capability; the UI must not simulate a conversation.

Shared Main is the initial chat scope. This maps to the existing `agent:main:main` conversation,
so a browser prompt and a Telegram prompt enter the same ordered agent loop. A "New session" action
creates an independent `SessionsDoc` conversation for work that should remain isolated. The session
switcher makes the scope explicit at all times.

Persisted browser defaults:

- Stream replies: on.
- Show tool activity: on, compact by default.
- Expand tool output: off by default.
- Preserve an unsent draft per session: on.
- Enter sends; Shift+Enter inserts a newline: on.
- Show reasoning: off.
- Default landing surface: Overview.
- Default chat scope: Shared Main.
- Auto-expand runtime inspector for failures: on.
- Auto-create a descriptive session title after the first settled turn: on.

Raw tool output and assistant-visible terminal output are redacted before browser delivery. The
browser does not receive unredacted transcript entries merely to hide them in CSS.

The title is derived deterministically from the first prompt. This avoids an additional model
submission, cost, and failure mode; users can rename it manually.

A normal send while the selected conversation is busy uses Pi Durable's follow-up admission. The
composer shows the queued position and offers explicit Steer and Stop controls only when those
capabilities are available. It does not silently change the busy-turn semantics.

## Data and transport

### Phase A: operational shell

Use the existing watchdog endpoints unchanged:

- `/api/status` and `/api/events` for live runtime state.
- `/api/usage` for usage and active task summaries.
- `/api/audit` for deploy events.
- `/api/backups` and backup download/actions for snapshots.
- `/api/auth/opencode` and `/api/config` for runtime settings.
- `/api/actions/swap`, `/api/actions/restart`, and `/api/actions/rollback` for confirmed operator
  actions.

The browser manages only presentation state in `localStorage`: theme, workspace mode, collapsed
regions, collapsed panels, and chat defaults. Durable runtime/session state never lives in browser
storage.

### Phase B: session read model

The agent exposes a loopback-only local control adapter and the watchdog proxies authenticated
HTTP routes to it. The adapter reads Pi Durable through the existing runtime/session manager; it
does not access harness SQLite tables directly from watchdog code.

Projected data includes:

- Session key, title, parent, kind, state, phase, model, timestamps, summary, and usage.
- Shared-main channel provenance for each displayed entry, sufficient to distinguish browser,
  Telegram, cron, and subagent-originated work without exposing private channel metadata.
- A bounded transcript window for the selected session.
- Conversation live state needed for running, waiting, retry, compacting, approval, and tool
  activity.
- Capability flags so the UI can distinguish unsupported actions from transient failures.

### Phase C: durable chat mutations

Prompt, steer, cancel, compact, and approval actions are sent through the same loopback agent
adapter and admitted through existing Pi Durable conversation/task APIs. The watchdog remains a
thin authenticated proxy. Browser prompt admission itself is a durable Pi Durable task, not an
in-memory HTTP promise: it records a stable request ID, admits to the selected conversation,
waits for `SubmissionSettled`, and resumes the Telegram mirror step after a restart.

Every mutation has:

- A stable request/deduplication ID.
- One Pi Durable task checkpoint for the admission and settled-reply phases.
- A capability check before display and before execution.
- A server-side state transition or explicit error.
- SSE invalidation/patch data for the affected session.
- Reconnect behavior that reconstructs the projection rather than trusting browser state.

For Shared Main, browser input and Telegram input are two admissions into the same conversation.
Both UIs project the same entries, live state, and final answer. Web-originated inputs and final
answers are also handed to the durable Telegram delivery queue for the authenticated owner, so the
owner sees one conversation across both surfaces. Stable conversation-entry IDs deduplicate
reconnect and transport retries. No user or group other than the owner session receives this
mirror.

## Security and failure behavior

- Keep the current host allowlist and bearer token boundary. The loopback agent adapter is not
  directly network-accessible.
- The shared-conversation projection is owner-scoped. A web operator can neither enumerate other
  Telegram users' conversations nor trigger a Telegram mirror to a different recipient.
- Proxy validation must bind paths and methods explicitly; wildcard proxying is prohibited.
- A disconnected agent adapter shows stale watchdog state plus a clear agent-control unavailable
  message.
- SSE disconnects show connection state and preserve the last valid snapshot.
- Failed mutations show the exact safe, redacted error and keep the relevant form or draft.
- Destructive controls remain disabled until the user confirms after reading the action impact.
- Browser errors, empty states, and loading states are explicit for every async surface.

## Frontend structure

Keep the watchdog dependency-free, but split the current 30 KB renderer into maintainable units:

- Shell/layout HTML and CSS.
- Reusable view fragments for Overview, Runtime, Settings, and later Chat/Sessions.
- Client-side state and SSE patch application.
- Typed API response guards and error normalization.
- Small testable formatters for status, time, size, usage, and redaction-safe output.

The server may still assemble these strings into one HTML response. No client build step or third
party runtime is required.

## Testing

- Preserve the existing dashboard HTTP, authorization, SSE, and action integration tests.
- Add renderer assertions for navigation landmarks, collapse controls, theme state, and accessible
  labels.
- Add pure tests for browser-state normalization and API response guards where practical.
- Add browser-level smoke coverage in a later dedicated test harness only if the existing project
  gains one; do not add Playwright solely for this feature.
- Verify desktop, narrow viewport, light/dark contrast, keyboard focus, reduced motion, loading,
  empty, error, reconnect, and unauthorized states.
- Run `pnpm check`, `pnpm test`, and `pnpm docs:check`.

## Rollout

1. Implement and ship the Phase A shell with all existing features mapped into routes and panels.
2. Add the loopback session read adapter and release Sessions as read-only.
3. Add durable chat actions behind a feature capability flag.
4. Expand Automations and advanced session management after the base transport is exercised.

The shell feature flag defaults on only after every existing dashboard capability is available in
the new routes. There is no period where a legacy page must be reverse-engineered by the operator.

## Open questions

None remain at the design level. The implementation calls are:

- Browser chat exposes only Phoenix `SessionsDoc` rows plus the main conversation.
- Shared Main is the default; independent sessions are explicit.
- Normal busy sends queue as follow-ups; steer remains explicit.
- Session titles are deterministic prompt derivatives until manually renamed.
- The existing owner Telegram channel mirrors Shared Main inputs and final answers.

Implementation will settle minor copy, exact icon choices, and responsive breakpoint details while
preserving the approved shell, collapse model, theme choices, chat defaults, and phased transport.
