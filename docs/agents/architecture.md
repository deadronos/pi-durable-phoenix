# Architecture

For the pictures — container topology, deploy lifecycle, the agent loop, tool exposure and durable state — see [architecture-map.md](architecture-map.md). Detailed [dashboard architecture](dashboard.md) and [deployment architecture](deployment-architecture.md) live in focused guides. For full rationale and state diagrams, see [docs/DESIGN.md](../DESIGN.md). Before adding a new mechanism, check [pi-durable-alignment.md](pi-durable-alignment.md) — most of what Phoenix needs already exists upstream.

## Workspace Packages

- `packages/core` (`@pi-phoenix/core`) — shared message-content readers (`content.ts`: `textOf`/`thinkingOf`, one place for the `thinking`/`redacted` shape), bounded HTTP byte collection (`bounded-bytes.ts`; callers retain their own headers, limits, parsing, and status policy), shared config (`phoenix.config.json`, validated by a closed-set schema whose rejections the dashboard's PUT repeats so the editor cannot store what the agent would discard), RBAC roles, persona manager, IPC path helpers, atomic JSON helpers (`writeFileAtomic`/`writeJsonAtomic`: temp file in the target's directory, `randomUUID` name, `wx` create, cleaned up after failed writes and renames; watchdog reuses these through the node-only entry point, while the standalone host broker keeps its own equivalent writer), audit utilities, shared runtime contracts, and secret redaction (`redact.ts`: known token formats, URL credentials, `Bearer` headers, PEM blocks, assignment-shaped secrets).
- `packages/memory` (`@pi-phoenix/memory`) — SQLite FTS5 memory index (`storage.ts`, exported via `@pi-phoenix/memory/storage`) and Pi Durable memory extension (`extension.ts`, exported via `@pi-phoenix/memory/extension`: `memory_search`, `memory_write`, `memory_read`, and the root-conversation `CompactionTask.beforeCompact` checkpoint hook). Path configuration, backup registration (`memory.sqlite`), and ordered shutdown stay in `@pi-phoenix/agent`.
- `packages/backups` (`@pi-phoenix/backups`) — Shared Node-only SQLite backup engine: online snapshots, worker-thread copies, manifests, integrity checks, listing, and retention. Audit JSONL helpers remain in core because deploy reporting and runtime events share that history.
- `packages/channel-telegram` (`@pi-phoenix/channel-telegram`) — grammY Telegram bot adapter. `TELEGRAM_COMMAND_GROUPS` is the single command table for `/help` and the ☰ menu, and a test compares it with `README.md`'s hand-written list (#121); `/start` and `/status` render the same facts through `formatStatusLines()`. Also inline approval buttons (whose callback `editMessageText` passes through `redactAndClamp`), one error wrapper that replies with a redacted message (`replyRedacted` covers the inline `catch` paths, while `/compact` uses `sendChunked` so >4096-char summaries are chunked), and the single redaction choke point for everything user-visible (`sendChunked`, live progress edits, failure/abort finalisation, approval summaries).
- `packages/agent` (`@pi-phoenix/agent`) — Pi Durable agent runtime (`runtime.ts`), memory path wiring, backup registration, and ordered shutdown for `@pi-phoenix/memory`, the Phoenix tools and the `beforeTool` gate in `src/tools/`, the hot zone (`hotzone.ts`), durable cron/heartbeat, hot-loadable plugins, MCP stdio bridge, and approval gates.
  `src/deploy-report.ts` owns bounded tree/Git comparisons and report assembly; `@pi-phoenix/core` retains the report data types and package inventory, while Telegram text formatting stays in `@pi-phoenix/channel-telegram`. It serves the `phoenix_status` tool and the `/deploy` runtime projection. Host swaps, rebuild IPC, and broker authorization remain in watchdog/host code. `src/sessions.ts` is now the composition root: `sessions/subagent-task.ts` runs one worker
  submission, `sessions/lifecycle.ts` is the compatibility façade over `sessions/admission.ts`
  (creation and task admission), `sessions/steering.ts` (steer and continue), and
  `sessions/closure.ts` (close); transaction ownership remains in the operation that commits each
  admission or state transition. `sessions/supervisor.ts` owns
  liveness/nudge/reclaim, `sessions/messaging.ts` the inter-session bus, and
  `sessions/{maintenance,budget,lease,reports,tools,types}.ts` the smaller pieces; every method's
  logic moved verbatim and `test/sessions-surface.test.ts` pins the pre-split export/prototype
  surface (#122). Since #211 the durable state moved next to those operations:
  `sessions/state.ts` owns `SessionsDoc`, `SessionLeaseDoc`, `SubagentReportsDoc`, the lease and
  retention decisions, and the owner-report type; `sessions/message-policy.ts` owns the
  inter-session guardrails; `sessions/supervisor-policy.ts` owns the nudge/reclaim decision.
  `packages/core/src/session-contract.ts` and `core/src/session-supervisor.ts` keep only the narrow
  contract the channel and dashboard read.
  `src/runtime.ts` is being split the same way (#122 criterion 3): `runtime/status.ts` renders the
  live progress line (`formatLiveStatus`, thinking and the running-output tail), `runtime/usage.ts`
  aggregates token/cost totals, `runtime/entry-text.ts` reads assistant-entry text,
  `runtime/agent-change.ts` builds the per-turn agent change; `runtime/tooling.ts` owns model
  thinking/compaction resolution, the tool-exposure surface, the tool-call counter extension, and
  the tool-call counter flush;
  `runtime/config-store.ts` owns `PhoenixConfigStore` validation/rejection auditing and owner
  notification; `runtime/budget.ts` wires `BudgetGuard` usage readers and sinks; `runtime/harness.ts`
  opens `Harness` and initializes the root conversation;
  `runtime/usage.ts` also owns the `/usage` reader and the dashboard snapshot writer; `runtime/backup.ts` owns the backup
  set (sources, worker-thread copy, 60 s schedule); `runtime/control.ts` the deploy/rebuild/view
  surface; `runtime/lifecycle.ts` the heartbeat file, the 60 s
  maintenance tick, boot-notice import and the ordered close; `runtime/conversation.ts` the turn path (`prepareConversation`, `prompt`,
  abort/reset/compact) and the Telegram user ↔ conversation mapping — which is why the factory now
  hands `prepareConversation` to `control-ui/admission.ts` instead of defining it itself. The returned object's remaining surfaces are built by
  `runtime/{skills,approvals,plugins,mcp,sessions}.ts`, each a `(deps) => Pick<PhoenixRuntime, …>` constructor. Control UI admission, chat, the prompt document, adapter, provenance, and read projections live together under `control-ui/`, while shared wire contracts remain in core. The interface keeps typing every member and
  its parameters (`runtime/sessions.ts` also owns `createSessionsProxy`, `SessionManager` wiring,
  and boot-time session/worktree recovery). The public types (`PhoenixRuntime`, its options, prompt/prune shapes) live in
  `runtime/types.ts` and are re-exported, so `runtime.ts` (1,895 → 438 lines) is the composition
  root only, and `test/runtime-surface.test.ts` pins the pre-split export list, every runtime member
  with its arity, and the helper output for fixed inputs.
  `src/cron.ts` is the stable cron façade: `CronManager` owns job admission/removal and `phoenix-cron` tool registration; `src/cron-task.ts` owns schedule/heartbeat policy and the registered durable task phases. The task factory remains the recovery boundary, and heartbeat classifier choices are checkpointed in the task-scoped decision doc by scheduled tick before the heartbeat is admitted.
  `src/tools/lifecycle.ts` is the composition root only (options, prompt sections, the tool gate, registration array); the tools themselves live in `tools/deploy.ts` (`phoenix_status`, `phoenix_sync_staging`, `phoenix_preflight`, `phoenix_request_swap`, `phoenix_request_rebuild`, `phoenix_queue_wakeup`), `tools/sessions.ts` (`phoenix_sessions`, `subagent_*`), and `tools/messaging.ts` (`session_send`, `session_inbox`) — a split that a fixture test pins against the pre-#122 surface.
- `packages/watchdog` (`@pi-phoenix/watchdog`) — Zero-external-dependency supervisor (`watchdog.ts`), log/crash-log store (`watchdog-logs.ts`), child process & heartbeat helpers (`watchdog-process.ts`), slot/rollback state transitions (`watchdog-transitions.ts`), snapshot projection (`watchdog-status.ts`), Blue/Green slot seeder (`bootstrap.ts`), HTTP/SSE dashboard (`dashboard.ts`), and host allowlist. The dashboard keeps host, token, origin, static proxy, and upgrade checks at the server boundary; endpoint groups live in `dashboard-routes/{status-events,operations,credentials-config,backup-audit}.ts`. The dependency-free dashboard renderer composes shell, style, and client modules through `dashboard-ui.ts`, with operational endpoints and an allowlisted Control UI proxy for reads and chat mutations. The proxy resolves the route and method before applying the shared dashboard JSON guard to an allowed mutation. Lifecycle transitions stay in `watchdog.ts`; the status module only projects a snapshot from supervisor state. The watchdog must boot and serve the dashboard while agent code is broken. Its runtime imports are Node built-ins, its own files, and the sole cross-package value entry point, `packages/core/src/node.ts`. That entry point exposes shared code such as atomic IPC JSON helpers, backups, Control UI contracts, and OpenCode credential resolution and audit. Its transitive value imports use Node built-ins and relative paths. The Pi Durable-backed `ControlUiPromptDoc` is agent-owned at `packages/agent/src/control-ui/prompt-doc.ts`; shared wire contracts remain in core. `packages/watchdog/test/builtin-imports.test.ts` enforces the import boundary. Watchdog source in the image is root-owned. The container runs the agent with passwordless sudo, so this is crash supervision within a shared privilege boundary.

## Package, Channel & Plugin Boundaries (#212)

Each workspace package has a `README.md` summarizing its ownership and entry points. The repo-wide rules:

### What `@pi-phoenix/core` owns (and the watchdog boundary)

`@pi-phoenix/core` holds shared contracts and utilities consumed by more than one package:

- **Shared IPC & Control UI contracts** — `ipc.ts` (slot/heartbeat/swap/rebuild paths and types) and `control-ui.ts` (snapshot, session projection, and prompt/chat wire shapes). The Pi Durable-backed `ControlUiPromptDoc` is owned by the agent under `packages/agent/src/control-ui/prompt-doc.ts`.
- **Atomic file helpers** — `writeFileAtomic` / `writeJsonAtomic` in `ipc.ts` (temp file in target directory, `randomUUID` name, `wx` create, cleanup on failed write/rename).
- **Redaction** — `redact.ts` (`redactText`, `redactAndClamp`, `redactConfigSnapshot`, `formatConfigSnapshot`).
- **Audit history** — `audit.ts` (shared audit event types and JSONL append/read helpers used by agent runtime and deploy reporting).
- **Backups** — `@pi-phoenix/backups` (`VACUUM INTO` backup sets, manifests, `PRAGMA integrity_check`, worker, listing, and retention).
- **Credential handling & auth audit** — `opencode-credentials.ts` (`resolveOpenCodeKey`, precedence across env / Phoenix store / pi fallback, fingerprint-only warnings) and `auth-audit.ts` (`auth-audit.jsonl` rotation and append).
- **Narrow cross-package contracts** — `session-contract.ts`, `session-supervisor.ts` (`sessionIsWedged` + config), `desktop.ts`, `decision-model.ts`, `roles.ts`, `untrusted.ts`, `origin.ts`, `tool-policy.ts`, and `phoenix-config*.ts`.

**Watchdog Node-only import graph:** `packages/watchdog` may only import Node built-ins (`node:*`), its own files, and `packages/core/src/node.ts` (by relative path, so boot never depends on `node_modules`). The core entry point reaches `packages/backups/src/index.ts` by relative path. Every module in this transitive value-import graph must keep imports free of bare specifiers (type-only imports are erased by Node). `packages/watchdog/test/builtin-imports.test.ts` enforces both halves.

### Workspace package vs. bundled extension vs. hot-loaded plugin

| Mechanism                                                                            | When to use                                                                                                                                                                        | Examples                                                                                                                |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **Workspace package** (`packages/*`)                                                 | A capability has a second consumer across packages (e.g. watchdog + agent, or channel + agent) or an independent lifecycle/distribution.                                           | `@pi-phoenix/core`, `@pi-phoenix/backups`, `@pi-phoenix/memory`, `@pi-phoenix/channel-telegram`, `@pi-phoenix/watchdog` |
| **Boot-registered bundled extension** (`packages/agent/src/*` via `defineExtension`) | Default home for durable agent features: tasks, `defineDoc` state, lifecycle hooks, and built-in tools that must survive restarts and participate in boot recovery.                | Sessions, cron/heartbeat, skills, budget, desktop, approvals, untrusted fence, tool usage                               |
| **Hot-loaded plugin loader** (`packages/agent/src/plugins.ts`, `hotzone.ts`)         | Operator-authored or runtime-added tools/extensions that reload via `registry.install` without a slot swap or image rebuild. Subject to the host's role gate (default owner-only). | Local plugins in the workspace/hot zone                                                                                 |

**Host-only responsibilities:** Approval enforcement (`beforeTool` gate in `tools/lifecycle.ts`, `roles.ts`, `approvals.ts`), boot recovery (watchdog supervision, `harness.resume()`, boot-notice import, session/worktree boot sweeps), and deployment orchestration (Blue/Green slot bootstrap/swap, preflight, host deploy broker) always stay with the host runtime and watchdog — never in hot-loaded plugins or channel adapters.

### Channel adapter boundary

`@pi-phoenix/channel-telegram` owns all Telegram-specific concerns: command tables (`TELEGRAM_COMMAND_GROUPS`), status/session formatting (`formatStatusLines`, `formatSessionBlocks`), inline approval buttons, the user-visible redaction/chunking choke point, and durable delivery receipts (`telegram.sqlite`). Do not extract a shared channel interface while Telegram is the only chat adapter; revisit only when a second channel adapter provides concrete requirements.

### Moving or adding a workspace package

Adding, renaming, or removing a workspace package is a **deployment change**, not just a TypeScript refactor. Update all four places in the same PR and verify with `pnpm check`, `pnpm docs:check`, and `pnpm test`:

1. **`Dockerfile`** — add or update `COPY packages/<pkg>/package.json packages/<pkg>/tsconfig.json ./packages/<pkg>/` before `RUN pnpm install --frozen-lockfile` so workspace resolution and layer caching include the package.
2. **Slot bootstrap (`packages/watchdog/src/bootstrap.ts`)** — ensure `seedSlot()` copies the package into Blue/Green slots (if it is agent-side; `packages/watchdog` stays image-owned) and update `packages/watchdog/test/bootstrap.test.ts`.
3. **Deploy drift reporting (`packages/core/src/deploy/types.ts`)** — update `DEPLOY_PACKAGES` so `/deploy` drift checks compare the new package set across live slot, staging slot, image, and `origin/main`.
4. **Boundary & preflight tests** — keep `packages/agent/test/slot-fixture.ts` and `packages/watchdog/test/builtin-imports.test.ts` aligned with the new package graph.

## Live Progress & Output Redaction

- `formatLiveStatus()` (`packages/agent/src/runtime/status.ts`) turns `pi.live` into the Telegram progress line: run/compaction/approval/retry state plus the **tail of the running tool's retained output** (last 8 lines, 160 chars each, `droppedLines` summarised as `(+N earlier lines)`).
- Thinking levels are resolved against the selected model (`resolveThinkingLevel`, `/status` shows the effective level and the supported set).
- `Telegram` progress edits are clamped to 3 500 chars; on failure or abort the live message is **finalised** (`⏹ Failed: …`) instead of being deleted, so a turn never leaves a stale "thinking" bubble.
- Everything user-visible is redacted first (`redactText`/`redactAndClamp`) and only then split/truncated — redacting after a split can leave a secret fragment no pattern matches.
- Telegram message chunks prefer a newline in the latter half of the 4,000 UTF-16 code unit
  window. The fallback moves a code point that crosses the limit to the next chunk.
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
- Empty/whitespace-only payloads are dropped before queueing or sending (`splitTelegramMessage` returns `[]`, and `saveReply` marks empty turns done), and permanent Telegram 4xx rejections (`400`, `403`, `404` — unlike transient `429`/`408`/`409`/`401` and `5xx`) mark the row `done = 1` instead of retrying forever (#247).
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

A subagent's final answer is delivered to the parent as a report, bounded at **4,000 characters**
(`SUBAGENT_REPORT_SUMMARY_CHARS`). The bound is not silent: a truncated report names how much was
omitted and how to get the rest, and **every** worker's task carries `SUBAGENT_REPLY_CONTRACT`,
which tells it to put the full report in a file and reply with a short summary naming that file.

A Phoenix session is a conversation plus operator metadata in `SessionsDoc`
(`packages/agent/src/sessions/state.ts`), keyed by names such
as `agent:main:main` and `agent:main:subagent-<slug>`. The `phoenix.subagent` background task
owns newly spawned delegated conversations. It submits with a task-scoped ID, waits on
`SubmissionSettled`, then records accounting and admits the owner's report in a harness
transaction. The owner can close a detached worker explicitly. A boot repair admits pending
reports stored by the earlier worker, and normalises session rows so no `phase` outlives the
transition that settled a session (`state` is authoritative; see the invariant in sessions.md).
`sessions/maintenance.ts` applies retention in one harness commit, reading the current session rows
and removing deleted sessions' queued reports in the same transaction.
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

Three consumers, one policy (`decideSupervisorAction`, pure, in
`packages/agent/src/sessions/supervisor-policy.ts`; the shared `sessionIsWedged` predicate stays in
`core/src/session-supervisor.ts` so the channel and dashboard can render it):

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
sender, 4000 chars per message) live in one pure function (`checkMessageGate`, in
`packages/agent/src/sessions/message-policy.ts`) and refusals are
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

`packages/backups/src/index.ts` snapshots a **set** — `agent.sqlite`, `memory.sqlite`,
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
retention — on a `node:worker_threads` worker (`packages/backups/src/worker.ts`), because a 43 MB `agent.sqlite`
copy plus its integrity check blocked timers, heartbeats and HTTP handlers for the whole duration.
The worker calls the identical function, so the set semantics above hold by construction rather than
by a second implementation that can drift. The agent's scheduled and `/backup` paths use it; the
watchdog's manual path still calls the synchronous `createBackupSet()` because `packages/watchdog`
needs an image rebuild.

The set builder reuses the result of `createSqliteBackup()` so each copy runs
`integrity_check` once. Each run stages its files with a unique `.tmp-<pid>-<uuid>` suffix
and creates an exclusive `backup-<stamp>.lock` directory before copying (#260). A competing
writer fails immediately, and a writer holding the reservation rejects an existing manifest.

The writer publishes verified members as hard links from their staged paths. Each link fails if
the final path already exists. The manifest is staged with exclusive creation (`wx`) and linked
last, so readers only see complete manifests. Failure cleanup removes the run's staged files and
any final member paths it linked successfully. The reservation is released after cleanup.
Backup creation, listing, and retention share the existing timestamp-shaped stamp format (#262).
Explicit stamps such as `2026-12-01T14-30-00-000Z` are supported. Arbitrary labels such as
`manual_1` are rejected before creating files. Backup source labels can still contain hyphens,
as in `pre-pr49`.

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
operations, `controller.ts` owns process lifecycle (`Xvfb` → `xfwm4` → `xfce4-panel` → `x11vnc` →
browser, started lazily on first use unless `desktop.startOnBoot` brings it up with the agent) and
the JSONL action log, and `extension.ts` registers `desktop_status`, `desktop_screenshot` and
`desktop_input`. `startOnBoot` exists because the lazy default leaves the VNC port closed after a
restart, which the noVNC page can only report as "failed to connect" (#270); a failed boot start is
logged and never blocks the agent. The public controller factory and its
injected runner/default behavior remain stable.

The split is the bundled capability boundary (#210): the **agent** owns the desktop lifecycle and
its tools, **core** owns the shared config/command contract, and the **watchdog** owns the
browser-facing transport (`packages/watchdog/src/desktop-proxy.ts`: noVNC static serving, WebSocket
upgrade checks, proxy authorization, and a 503 that names a dead display instead of a bodiless 502). The watchdog never imports agent code. Desktop stays
agent-local; a second consumer or an independent distribution is the trigger to revisit a workspace
package.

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
- **Input cannot become a flag or a log entry (#108, #240).** `xdotool type`/`key` get `--` after the
  verb (`--help` is typed, not parsed); `key` is validated against a keysym/chord allowlist;
  `buildBrowserArgs()` rejects empty, control-character, and `-`-prefixed URLs via
  `isSafeBrowserUrl()` and places `--` before the browser URL; a `type`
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

## noVNC on the dashboard (#89)

See [dashboard HTTP and desktop proxy architecture](dashboard.md#novnc-on-the-dashboard-89).

## Deploy lock (#110)

See [host deploy broker architecture](deployment-architecture.md#deploy-lock-110).

## Dashboard HTTP hardening (#107)

See [dashboard HTTP hardening](dashboard.md#dashboard-http-hardening-107).

## Deploy feedback and command discoverability (#93)

See [deployment feedback and command discoverability](deployment-architecture.md#deploy-feedback-and-command-discoverability-93).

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
  fence early or forge a nested one — even when external input already starts with a fence-shaped
  prefix (#240).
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
  `packages/agent/src/control-ui/provenance.ts`). Legacy entries with a bare source string still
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

Use counts and last-used timestamps, plus pending draft metadata, live in the Pi Durable session-scoped `SkillsDoc`. Published invocation is owner-only when it can execute a `skill.ts`; list/search/show remain readable. Captured workflows are written atomically under `skills/.drafts/<id>/` and are never published automatically. A qualifying owner turn needs at least three distinct tools, a failure followed by later success, an explicit verification in the final answer, and at least one step that actually carried arguments — an argument-free draft is not staged at all (#218). A draft records the request that started it (as `## Goal`/`## Trigger` and as the derived slug in `name`, with the capture id kept only as the `draft:` frontmatter line), each step's **concrete arguments** run through `redactDraftText` and bounded with explicit `…[N chars]` / `…[N more items]` markers, the error plus the step that recovered for a failed call (a failure with no captured reason is dropped), and the command that proved the result. Tool-result bodies are never embedded; a failed step keeps only its error excerpt. `/skill approve` is the only promotion path.

## Important Naming Distinction: Two `AGENTS.md` Files

- **Repo root `AGENTS.md`** (this repository): Coding-agent instructions for developing `pi-durable-phoenix`.
- **Persona `AGENTS.md`** (`personas/<name>/AGENTS.md` inside runtime/workspace): Runtime system-prompt instructions for the personal assistant persona. Do not confuse the two.

## Budget guard extension (#129, #208)

`packages/agent/src/budget/index.ts` is the single entry point for the bundled Pi Durable budget
extension (`phoenix-budget-guard`), combining period accounting (`accounting.ts`) and the durable
task/tool/doc guard (`guard.ts`, task `phoenix.budget-guard`, doc `phoenix.budget`). The host
supplies a live config reader, a usage reader (`readUsage` and optional `readSessionUsage`), and
notification sinks (`audit` and `telegram` keyed by stable notice IDs). The extension is always
registered at boot so `harness.resume()` can recover a pending `phoenix.budget-guard` task even
after enforcement is disabled, while task creation and hard-stop refusals remain opt-in. It exposes
`budget_status` to owner conversations, and the Telegram and Control UI prompt entry points share
its admission decision.

## Decision model providers (#135, #209)

The boundary is three-way, and each side has one job:

- **Core contract** (`packages/core/src/decision-model.ts`) owns redaction, the deadline, enum and
  confidence validation, and the caller-triggered fallback. `confidenceThreshold` extends that
  fallback from _error_ to _uncertainty_: below it — or with no confidence reported while it is set
  — the caller's fallback wins, so an unsure classifier means "a human decides" rather than a
  guess (0 disables the gate, the default).
- **Agent adapters** (`packages/agent/src/decision-model.ts`, `decision-model-kev.ts`) own transport
  and response mapping only. They do not redact or validate, so adding a provider cannot fork the
  policy; core runs both before and after the adapter.
- **Caller** (`packages/agent/src/cron-task.ts` for the heartbeat gate) owns the fallback choice and
  its durable checkpoint. The heartbeat commits `HeartbeatDecisionDoc` — keyed by the scheduled tick
  — before admitting the heartbeat. Recovery with the same `runAt` reuses the saved choice instead
  of asking the model again; the next tick replaces the record, so storage stays bounded.

The agent resolves the provider by name (`selectProvider` in `agent/src/decision-model.ts`), most
specific first: a workspace plugin's optional `decisionProvider` export, the built-in **`kev`**
adapter, or an OpenAI-compatible endpoint from `decisionModel.providers.<id>`. `kev` is _not_
OpenAI-shaped — it posts to `/v1/systemone` with one `choice` question whose `criteria` are the
caller's labels and probes `GET /v1/models`. A backend with a different protocol can supply its
transport and response mapping through a workspace plugin.

For a minimal plugin registration example and its loader contract, see
[`decision-model-providers.md`](decision-model-providers.md). The integration test
`packages/agent/test/decision-model.test.ts` loads a workspace plugin and exercises provider
selection through the normal heartbeat path.

The Kev and OpenAI-compatible adapters are bundled with the agent. Revisit a workspace package
when another consumer needs the bundled adapters or they need an independent release lifecycle
(#230).

Every failure path returns `req.fallback` with `source: "fallback"` and has its own test against a
real `node:http` server: unreachable, non-2xx, deadline, unparsable body, out-of-enum choice, low
confidence, and a threshold with no confidence. `packages/agent/test/fixtures/decision-model-approval-matrix.json`
is the live 7-case approval matrix; `pnpm eval:decision` prints per-case choice, confidence and
latency and skips when the endpoint is unreachable (CI has no `host.docker.internal`).
