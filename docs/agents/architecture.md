# Architecture

For the pictures — container topology, deploy lifecycle, the agent loop, tool exposure and durable state — see [architecture-map.md](architecture-map.md). For full rationale and state diagrams, see [docs/DESIGN.md](../DESIGN.md). Before adding a new mechanism, check [pi-durable-alignment.md](pi-durable-alignment.md) — most of what Phoenix needs already exists upstream.

## Workspace Packages

- `packages/core` (`@pi-phoenix/core`) — shared message-content readers (`content.ts`: `textOf`/`thinkingOf`, one place for the `thinking`/`redacted` shape), shared config (`phoenix.config.json`), RBAC roles, persona manager, IPC path helpers, atomic JSON helpers, SQLite FTS5 memory, audit/backup utilities, deploy drift reporting (`deploy-report.ts`), and secret redaction (`redact.ts`: known token formats, URL credentials, `Bearer` headers, PEM blocks, assignment-shaped secrets).
- `packages/channel-telegram` (`@pi-phoenix/channel-telegram`) — grammY Telegram bot adapter, commands (`/status`, `/deploy`, `/persona`, `/cron`, `/heartbeat`, `/memory`, `/plugins`, `/mcp`, `/config`, `/roles`, `/allow`, `/revoke`, `/steer`, `/abort`, `/compact`, `/reset`), inline approval buttons, a `Hot zone: N module(s)` line in `/status`, and the single redaction choke point for everything user-visible (`sendChunked`, live progress edits, failure/abort finalisation, approval summaries).
- `packages/agent` (`@pi-phoenix/agent`) — Pi Durable agent runtime (`runtime.ts`), lifecycle tools (`src/tools/lifecycle.ts`: `phoenix_status`, `phoenix_sync_staging`, `phoenix_preflight`, `phoenix_request_swap`, `phoenix_request_rebuild`, `phoenix_queue_wakeup`), the hot zone (`hotzone.ts`), durable cron/heartbeat, hot-loadable plugins, MCP stdio bridge, and approval gates.
- `packages/watchdog` (`@pi-phoenix/watchdog`) — Zero-external-dependency supervisor (`watchdog.ts`), Blue/Green slot seeder (`bootstrap.ts`), HTTP/SSE dashboard (`dashboard.ts`), and host allowlist. The dependency-free dashboard renderer composes shell, style, and client modules through `dashboard-ui.ts`, with the API surface unchanged. Watchdog source in the image is root-owned. The container runs the agent with passwordless sudo, so this is crash supervision within a shared privilege boundary.

## Blue/Green Slot Layout

The Watchdog runs the active agent from `runtime/current` (symlink to `runtime/slots/blue` or `runtime/slots/green`).

- Each seeded slot is a self-contained pnpm workspace containing:
  - `package.json` (private root with dev toolchain `@types/node`, `oxfmt`, `oxlint`, `typescript`, plus a `docs:check` script)
  - `pnpm-workspace.yaml`, `tsconfig.base.json`, `.oxlintrc.json`, `.oxfmtrc.json`, `.seeded`
  - `packages/{core,channel-telegram,agent}` (`src/`, `package.json`, `tsconfig.json`)
  - `AGENTS.md`, `docs/` and `scripts/` — the progressive-disclosure docs and drift check, copied so the agent editing a slot can read the guidance it is expected to maintain and run `pnpm docs:check` there (#22)
- Self-edits target the **inactive staging slot**; `phoenix_preflight` runs `pnpm -r typecheck`, `pnpm exec oxlint packages`, and `pnpm exec oxfmt --check packages` before `phoenix_request_swap`.
- A candidate that fails before its first healthy heartbeat rolls back to `lastKnownGoodSlot` and writes `rollback-notice.json`. A stale heartbeat from an established slot triggers a restart. Readiness requires a fresh heartbeat from the live child in the current slot and generation.

## Live Progress & Output Redaction

- `formatLiveStatus()` (`packages/agent/src/runtime.ts`) turns `pi.live` into the Telegram progress line: run/compaction/approval/retry state plus the **tail of the running tool's retained output** (last 8 lines, 160 chars each, `droppedLines` summarised as `(+N earlier lines)`).
- Thinking levels are resolved against the selected model (`resolveThinkingLevel`, `/status` shows the effective level and the supported set).
- `Telegram` progress edits are clamped to 3 500 chars; on failure or abort the live message is **finalised** (`⏹ Failed: …`) instead of being deleted, so a turn never leaves a stale "thinking" bubble.
- Everything user-visible is redacted first (`redactText`/`redactAndClamp`) and only then split/truncated — redacting after a split can leave a secret fragment no pattern matches.
- Reasoning is **not** displayed: `LiveState.generation.message` carries `thinking` parts, but showing them is opt-in work (issue #23) because reasoning routinely contains secrets.

## Telegram Delivery

- Telegram text turns and `/steer` persist the update in `runtime/data/telegram.sqlite` before the polling handler returns. The bridge dispatches saved input immediately while polling and submits it with the original request ID, which lets Pi Durable reuse the turn after a restart.
- Final replies and proactive cron output share the durable delivery queue. Cron can enqueue before Telegram starts. Telegram delivery records each confirmed message chunk and resumes from the remaining chunk on restart. Graceful shutdown lets any active Telegram sends finish and record their receipts within the worker shutdown deadline. If Telegram accepts a new message but the process dies before recording the response, a retry can duplicate that chunk.
- Keep `telegram.sqlite` with the runtime volume. The existing `agent.sqlite` backup covers the Pi Durable harness database.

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
bounds a run; the guard bounds repetition inside it.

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

## MCP Tool Bridge

Pi MCP handles stdio startup, request handling, and paginated tool discovery. A missing executable
appears as a disconnected server in `/mcp` status. Phoenix owns server configuration and maps
discovered tools into the Durable registry.

## Hot Zone (In-Place Tool Modules)

`packages/agent/src/hot/` in the **live** slot is hot-reloadable, so an agent-authored tool edit lands on the next turn without a swap:

- Normal scans skip unchanged file timestamps. The shared extension loader uses a fresh ESM import
  revision for every reload, including a forced reload with the same timestamp.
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

`skill_list`, `skill_search`, `skill_show`, `skill_invoke`, and `skill_drafts` expose the registry to the agent; `/skill` provides the corresponding Telegram surface. Skill files are discovered without importing executable code. Prose skills substitute `{{parameter}}` placeholders; typed entrypoints export a function or an object with `invoke()`.

Use counts and last-used timestamps, plus pending draft metadata, live in the Pi Durable session-scoped `SkillsDoc`. Published invocation is owner-only when it can execute a `skill.ts`; list/search/show remain readable. Captured workflows are written atomically under `skills/.drafts/<id>/` and are never published automatically. A qualifying owner turn needs at least three distinct tools, a failure followed by later success, and an explicit verification in the final answer. Drafts persist only tool names, argument structure, and recovery evidence: raw argument values and tool-result text are omitted before filesystem writes. `/skill approve` is the only promotion path.

## Important Naming Distinction: Two `AGENTS.md` Files

- **Repo root `AGENTS.md`** (this repository): Coding-agent instructions for developing `pi-durable-phoenix`.
- **Persona `AGENTS.md`** (`personas/<name>/AGENTS.md` inside runtime/workspace): Runtime system-prompt instructions for the personal assistant persona. Do not confuse the two.
