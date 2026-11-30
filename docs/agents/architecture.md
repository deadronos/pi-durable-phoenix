# Architecture

For full rationale and state diagrams, see [docs/DESIGN.md](../DESIGN.md).

## Workspace Packages

- `packages/core` (`@pi-phoenix/core`) — Shared config (`phoenix.config.json`), RBAC roles, persona manager, IPC path helpers, atomic JSON helpers, SQLite FTS5 memory, audit/backup utilities, deploy drift reporting (`deploy-report.ts`), and secret redaction (`redact.ts`: known token formats, URL credentials, `Bearer` headers, PEM blocks, assignment-shaped secrets).
- `packages/channel-telegram` (`@pi-phoenix/channel-telegram`) — grammY Telegram bot adapter, commands (`/status`, `/deploy`, `/persona`, `/cron`, `/heartbeat`, `/memory`, `/plugins`, `/mcp`, `/config`, `/roles`, `/allow`, `/revoke`, `/steer`, `/abort`, `/compact`, `/reset`), inline approval buttons, a `Hot zone: N module(s)` line in `/status`, and the single redaction choke point for everything user-visible (`sendChunked`, live progress edits, failure/abort finalisation, approval summaries).
- `packages/agent` (`@pi-phoenix/agent`) — Pi Durable agent runtime (`runtime.ts`), lifecycle tools (`src/tools/lifecycle.ts`: `phoenix_status`, `phoenix_sync_staging`, `phoenix_preflight`, `phoenix_request_swap`, `phoenix_request_rebuild`, `phoenix_queue_wakeup`), the hot zone (`hotzone.ts`), durable cron/heartbeat, hot-loadable plugins, MCP stdio bridge, and approval gates.
- `packages/watchdog` (`@pi-phoenix/watchdog`) — Zero-external-dependency supervisor (`watchdog.ts`), Blue/Green slot seeder (`bootstrap.ts`), HTTP/SSE dashboard (`dashboard.ts`), and host allowlist. Watchdog source in the image is root-owned. The container runs the agent with passwordless sudo, so this is crash supervision within a shared privilege boundary.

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
- `Telegram` progress edits are clamped to 3 500 chars; on failure or abort the live message is **finalised** (`⏹ Failed: …`) instead of being deleted, so a turn never leaves a stale "thinking" bubble.
- Everything user-visible is redacted first (`redactText`/`redactAndClamp`) and only then split/truncated — redacting after a split can leave a secret fragment no pattern matches.
- Reasoning is **not** displayed: `LiveState.generation.message` carries `thinking` parts, but showing them is opt-in work (issue #23) because reasoning routinely contains secrets.

## Telegram Delivery

- Telegram text turns and `/steer` persist the update in `runtime/data/telegram.sqlite` before the polling handler returns. The bridge dispatches saved input immediately while polling and submits it with the original request ID, which lets Pi Durable reuse the turn after a restart.
- Final replies and proactive cron output share the durable delivery queue. Cron can enqueue before Telegram starts. Telegram delivery records each confirmed message chunk and resumes from the remaining chunk on restart. Graceful shutdown lets any active Telegram sends finish and record their receipts within the worker shutdown deadline. If Telegram accepts a new message but the process dies before recording the response, a retry can duplicate that chunk.
- Keep `telegram.sqlite` with the runtime volume. The existing `agent.sqlite` backup covers the Pi Durable harness database.

## Post-Boot Wake-Ups

A turn can be queued to survive a restart instead of being lost to it:

- `phoenix_queue_wakeup({ prompt, reason?, delaySeconds? })` writes `runtime/data/wake-up.json` (`WakeupNotice` in `packages/core/src/ipc.ts`).
- On boot, `handlePostBootNotices()` consumes it **after** the rollback / swap / rebuild notices, deletes the file, notifies `⏰ Wake-up (…)`, and runs `prompt(notice.prompt, { requestId: "wakeup:<requestedAt>" })` as the owner conversation, then posts the answer.
- This is the same hook the rollback path uses to feed crash diagnostics back into a turn; it is deterministic (no polling) and durable (the file survives swaps, restarts and container rebuilds).
- Recurring work still belongs in durable cron (`/cron`, `@every 30s`+) — a wake-up fires once per boot.

## Sessions & Subagents

Sessions are conversations plus a durable store (`SessionsDoc`), keyed `agent:<agent>:<session>` — `agent:main:main` for the owner conversation, `agent:main:subagent-<slug>` for delegated work. `SessionManager` (`packages/agent/src/sessions.ts`) creates/lists/steers/closes them; the tools (`phoenix_sessions`, `subagent_spawn`, `subagent_steer`, `subagent_close`) and `/agents`, `/agent <key> <message>` are the surfaces. Subagents are created with `cwd` = staging slot and a tool filter that strips swap/rebuild — only `main` deploys. Each session is driven by a durable `phoenix.subagent` task (budget gate → staging lease → submit → settle → usage accounting → report delivered to `main` as a follow-up turn), so work survives swaps and rebuilds. A reusable warm worker (`agent:main:subagent-worker`) is compacted when idle above an absolute token threshold (`lastCompactedAt` records it; the run summary is preserved); `SessionLeaseDoc` keeps exactly one writer on the staging slot; retention (`sessions.retention`, `planSessionPrune`) archives then deletes idle sessions by age and size while protecting `main`, the warm worker and any `keep` glob; owner-role sessions other than `main` cannot write persona files or memory. Details and owner decisions: [sessions.md](sessions.md).

## Hot Zone (In-Place Tool Modules)

`packages/agent/src/hot/` in the **live** slot is hot-reloadable, so an agent-authored tool edit lands on the next turn without a swap:

- `HotZone` (`packages/agent/src/hotzone.ts`) scans the directory, skips files whose `mtimeMs` is unchanged, imports the rest with `?v=<mtime>` cache-busting, and installs the exported `Extension` (`Registry.install` replaces an extension by name, so no duplicates).
- Failures are isolated: a module that throws or exports no `Extension` keeps the **previous version serving** and is reported in `phoenix_status` → `hotZone.errors`. Deleted files are uninstalled.
- Reload points: boot, before every prompt (a `stat` scan of a tiny dir), and `/plugins reload`.
- Write-scope exception: the file tools may write `<liveDir>/packages/agent/src/hot/**` (`ToolAccessContext.hotDirs`). This is the one sanctioned mutation of the live slot — validated on import, previous version kept on failure.
- Limits: ESM cannot unload modules, so hot modules must be stateless factories; new tools appear on the next request; only the extension surface is hot — commands, config schema, the runtime loop (swap) and the watchdog/image (rebuild) stay cold.

## Important Naming Distinction: Two `AGENTS.md` Files

- **Repo root `AGENTS.md`** (this repository): Coding-agent instructions for developing `pi-durable-phoenix`.
- **Persona `AGENTS.md`** (`personas/<name>/AGENTS.md` inside runtime/workspace): Runtime system-prompt instructions for the personal assistant persona. Do not confuse the two.
