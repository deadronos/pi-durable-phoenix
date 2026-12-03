# `pi-phoenix` — Architecture & Design Document

> [!NOTE]
> **Historical design record (M1–M3).** This document captures the original Blue/Green Watchdog design and early milestone layout. For the current architecture, package boundaries, sessions, dashboard, and deployment details, see:
>
> - [docs/agents/architecture.md](agents/architecture.md) & [docs/agents/architecture-map.md](agents/architecture-map.md)
> - [docs/agents/sessions.md](agents/sessions.md)
> - [docs/agents/dashboard.md](agents/dashboard.md)
> - [docs/agents/deployment-architecture.md](agents/deployment-architecture.md) & [docs/agents/deploy-and-runtime.md](agents/deploy-and-runtime.md)

`pi-phoenix` is a self-hosted, always-on personal AI agent built on **`@earendil-works/pi-durable`**, **`grammy`** (Telegram long polling), and an isolated **Blue/Green Watchdog supervisor**.

It is designed so the agent can **safely modify its own TypeScript source code, install packages, add new tools, and switch to the new version**—without mutating the running process, losing conversation state, or stranding itself on a broken build.

---

## 1. Why Blue/Green Slots + Watchdog (vs. In-Place Git Rollback)

An in-place `git reset --hard` rollback works for simple single-file edits, but breaks down in practice:

| Failure Mode                             | In-Place Git Rollback                                            | Blue/Green Slots + Watchdog                                                               |
| :--------------------------------------- | :--------------------------------------------------------------- | :---------------------------------------------------------------------------------------- |
| Editing live code while serving Telegram | Half-written files can break dynamic imports or concurrent tools | Live slot is **read-only**; all edits happen in the inactive staging slot                 |
| `pnpm install` adds a bad dependency     | `git reset --hard` does **not** restore `node_modules`           | Each slot has its own isolated `node_modules` (fast via pnpm's content-addressable store) |
| Rollback speed on bad boot               | Requires `git reset` + `pnpm install`                            | **Atomic symlink flip** (`runtime/current` → previous slot) in `< 1 ms`                   |
| Untracked / generated files              | Can leak across rollbacks                                        | Previous slot is completely untouched                                                     |

Git is still useful inside the repo for human history and diffs, while **Blue/Green slots** handle safe live-swapping and instant rollback.

---

## 2. Directory & Runtime Layout

```text
pi-durable-phoenix/
├── packages/
│   ├── agent/                      # Source template for the self-modifiable agent
│   │   ├── src/
│   │   │   ├── index.ts            # Boot, Harness.open(), resume(), heartbeat, post-boot report
│   │   │   ├── config.ts           # Typed env config (Telegram, LLM provider/model, paths)
│   │   │   ├── ipc.ts              # Shared file-IPC helpers (heartbeat, restart.flag, deploy-state)
│   │   │   ├── telegram.ts         # Grammy bot, allowlist, commands, typing loop, idempotency
│   │   │   └── tools/
│   │   │       ├── index.ts        # Extension registry (CodingTools + PhoenixLifecycle + custom/)
│   │   │       ├── lifecycle.ts    # Composition root: options, prompt sections, beforeTool gate
│   │   │       ├── deploy.ts       # phoenix_status, phoenix_sync_staging, phoenix_preflight, phoenix_request_swap
│   │   │       ├── sessions.ts     # phoenix_sessions, subagent_spawn/steer/continue/close/prune/lease_break
│   │   │       ├── messaging.ts    # session_send, session_inbox
│   │   │       └── custom/         # Drop-in directory for agent-authored tools
│   │   └── package.json
│   └── watchdog/                   # Immutable supervisor (ZERO external runtime dependencies)
│       ├── src/
│       │   ├── watchdog.ts         # Spawns active slot, monitors heartbeat, handles swap & rollback
│       │   ├── bootstrap.ts        # Seeds runtime/slots/blue & green from packages/agent
│       │   └── state.ts            # Atomic JSON & symlink operations for deploy-state
│       └── package.json
└── runtime/                        # Created at runtime (gitignored, persistent across edits)
    ├── data/
    │   ├── agent.sqlite            # Pi Durable SQLite database (WAL mode)
    │   ├── deploy-state.json       # Active slot, lastKnownGoodSlot, generation, pendingSwap
    │   ├── heartbeat.json          # Updated every 3s by healthy agent ({ pid, slot, generation, ts })
    │   ├── restart.flag            # Written by agent before exit(42) to request a slot swap
    │   ├── last-crash.log          # Captured stderr/stdout tail from failed boot
    │   └── rollback-notice.json    # Written by watchdog after rollback; consumed by agent on boot
    ├── slots/
    │   ├── blue/                   # Independent copy of packages/agent
    │   └── green/                  # Independent copy of packages/agent
    └── current -> slots/blue       # Atomic symlink pointing to active slot
```

---

## 3. Lifecycle & State Machine

### A. Normal Boot & Crash Recovery

1. `watchdog` reads `runtime/data/deploy-state.json` (initializing `blue` if first run) and ensures `runtime/current` points to `activeSlot`.
2. `watchdog` spawns `node src/index.ts` inside `runtime/current` with `PHOENIX_SLOT`, `PHOENIX_GENERATION`, `PHOENIX_STAGING_DIR`, and `PHOENIX_DATA_DIR`.
3. `agent` opens SQLite via `openNodeSqliteStorage(dataDir + "/agent.sqlite")` and calls `Harness.open(...)` + `harness.resume()`.
   - **Replay-safe tools** (`replay: "safe"`) resume automatically if interrupted.
   - **Non-replayable tools** (default in Pi Durable: `write`, `edit`, `bash`, `phoenix_request_swap`) surface an `interrupted` result to the LLM instead of re-executing side effects.
4. `agent` starts Telegram long polling (or headless mode in tests) and begins writing `heartbeat.json` every 3 seconds with `{ pid, slot, generation, ts }`.
5. Once `watchdog` sees a fresh heartbeat matching the spawned `pid` and `generation` within the **boot grace window** (default `15s`), it marks `activeSlot` as `lastKnownGoodSlot`.

### B. Safe Self-Modification & Blue/Green Swap

```text
[User in Telegram] ──► "Add a weather tool and switch to it"
        │
        ▼
[1. Sync Staging]   Agent calls `phoenix_sync_staging` (copies live slot → inactive slot)
        │
        ▼
[2. Edit Staging]   Agent edits files in staging slot via `read`/`write`/`edit`/`bash`
        │           (live slot is untouched; `beforeTool` hook blocks writes outside staging)
        ▼
[3. Pre-Flight]     Agent calls `phoenix_preflight` → runs `tsc --noEmit` (TS 7) + `oxlint` + `oxfmt --check`
        │
        ▼
[4. Request Swap]   Agent calls `phoenix_request_swap(reason)`:
        │           - Runs preflight gate
        │           - Writes `data/restart.flag` ({ targetSlot, reason, chatId })
        │           - Returns tool result cleanly (commits to SQLite!)
        │           - Schedules graceful `harness.close()` + `process.exit(42)` after 300ms
        ▼
[5. Watchdog Swap]  Watchdog sees exit code 42 + `restart.flag`:
        │           - Atomically updates `runtime/current` symlink → `targetSlot`
        │           - Increments `generation`, spawns new slot, starts 15s grace timer
        │
        ├──► [Success: Heartbeat matches new PID & generation]
        │      - Watchdog promotes `targetSlot` to `lastKnownGoodSlot`
        │      - New agent sees `swap-success` marker → sends "✅ Switched to <slot> (gen N)"
        │
        └──► [Failure: Crash or heartbeat timeout within 15s]
               - Watchdog captures stderr tail → `data/last-crash.log`
               - Watchdog writes `data/rollback-notice.json`
               - Watchdog atomically flips `runtime/current` back to `lastKnownGoodSlot`
               - Watchdog restarts `lastKnownGoodSlot`
               - Recovered agent reads `rollback-notice.json` + `last-crash.log`,
                 notifies Telegram user, and injects the diagnostics into the conversation
                 so the LLM can fix the staging slot and retry.
```

---

## 4. Safety & Guardrails

1. **Strict Telegram Allowlist:** Every update checks `ctx.from?.id === ALLOWED_TELEGRAM_USER_ID` before touching the harness.
2. **Idempotent Message Admission:** Every Telegram message submits with `requestId: "tg:<chatId>:<messageId>"` so redelivered updates never duplicate runs.
3. **Write-Scope Guard (`beforeTool` Hook):** A Pi Durable `ToolTask` hook blocks `write` and `edit` calls targeting paths outside the inactive staging slot—preventing accidental mutation of the live slot or the watchdog.
4. **Clean Exit After Commit:** `phoenix_request_swap` is **non-replayable** and returns its tool result _before_ triggering graceful shutdown (`harness.close()` → `process.exit(42)`). This ensures Pi Durable commits the tool result cleanly and never enters a restart loop on `harness.resume()`.
5. **Watchdog Isolation:** `packages/watchdog` has **zero external npm dependencies**, never imports `@earendil-works/*` or `grammy`, and never opens `agent.sqlite`.
6. **Crash-Loop Backoff:** If even `lastKnownGoodSlot` crashes repeatedly (e.g., invalid API key or network outage), the watchdog applies capped exponential backoff instead of spin-looping.

---

## 5. Toolchain Choices

- **Node.js `>= 22.19` (tested on Node 26):** Native `node:sqlite` + native TypeScript execution (`erasableSyntaxOnly: true`), eliminating build steps and `tsx` runtime overhead.
- **TypeScript 7 (`typescript@7.0.2`):** Native Go-based `tsc --noEmit` makes agent pre-flight typechecking near-instant.
- **`oxlint` + `oxfmt`:** Rust-based linting and formatting gates run in milliseconds inside `phoenix_preflight`.
- **`pnpm`:** Strict workspace dependency isolation plus a content-addressable store so installing packages in a staging slot is fast and disk-cheap.

---

## 6. Watchdog Dashboard, Docker & Tailscale

### Immutable Watchdog Dashboard

The Web UI (`packages/watchdog/src/dashboard.ts`) is hosted by the **Watchdog**, not the agent:

- Stays online across Blue/Green swaps, boot failures, and rollbacks.
- Uses zero external npm dependencies (`node:http` + SSE) and binds to `127.0.0.1:3030` by default.
- Enforces `Host` allowlisting (localhost + `*.ts.net`), same-origin checks + `application/json` on mutations, bounded SSE connections, and optional `PHOENIX_DASHBOARD_TOKEN` bearer authentication.
- **Watchdog in Docker:** The image includes root-owned Watchdog code outside the Blue/Green slots. The container user has passwordless sudo, so the Watchdog is a crash supervisor within the same privilege boundary. Host rebuilds require independent approval in the [deploy broker](agents/deploy-and-runtime.md#host-deploy-broker-deployhost-deploy-brokerts).

### Docker & Tailscale Sidecar

- **Container isolation + `sudo`:** Runs as non-root `phoenix` with passwordless `sudo` inside the container so the agent can install system packages without touching the host OS.
- **Persistent volumes:** `phoenix_runtime` (`/app/runtime`, including optional `data/init.sh` replayed on boot), `phoenix_home` (`/home/phoenix`, including pre-cloned `~/workspace/pi-durable-phoenix`), `phoenix_opt` (`/opt/phoenix`), and `phoenix_pnpm_store` (`/pnpm-store`).
- **Private Tailnet HTTPS:** `docker-compose.tailscale.yml` attaches `phoenix` to a `tailscale/tailscale` sidecar (`network_mode: service:tailscale`) with `deploy/tailscale-serve.json`, exposing the Dashboard privately over HTTPS with zero host ports published.
- **OpenCode Go Auth:** The Dashboard can save an `opencode-go` API key to `${XDG_DATA_HOME:-~/.local/share}/opencode/auth.json` (`0600`, atomic replace) and write `runtime/data/model-config.json`, which `packages/core/src/config.ts` loads automatically on boot and hydrates into `OPENCODE_API_KEY`. Resolution order is env → that store → the pi CLI's `~/.pi/agent/auth.json` (fallback only, never written), one resolver for the agent and the watchdog; every credential change is fingerprinted into `runtime/data/auth-audit.jsonl`. See [docs/agents/deploy-and-runtime.md](agents/deploy-and-runtime.md#opencode-credentials-which-store-wins-131).

---

## 7. Runtime Config, RBAC Roles & Personas (M1)

- **Hot-Reloaded Behavior Config (`runtime/data/phoenix.config.json`):** Validated via `@earendil-works/pi-schema` (`packages/agent/src/phoenix-config.ts`) and editable live from the Watchdog Dashboard (`GET`/`PUT /api/config`) without restarting or editing TypeScript. Controls model/thinking defaults, compaction & retry policies, tool toggles (`enableCodingTools`, `enableShell`, `enableCustomTools`), RBAC rules, and default persona.
- **Multi-User RBAC (`packages/agent/src/roles.ts`):**
  - `owner`: full access on `root` (and `/allow`, `/revoke`, `/roles`, `/config`, `phoenix_*` self-modification, `bash`).
  - `trusted`: isolated per-user Pi Durable conversation (`UserConversationsDoc`), `read` scoped to `workspaceDir`/`personasDir` + safe custom tools; blocked from `bash`, `write`, `edit`, and `phoenix_*`.
  - `guest`: isolated per-user conversation, chat + safe custom tools only, default `maxTurns: 5`.
  - Child subagents/forks inherit the parent conversation's `ConversationRoleDoc` and `ConversationPersonaDoc` via `HarnessOptions.conversationCreated` to prevent privilege escalation.
- **Personas (`packages/agent/src/personas.ts`):** Defaults to `main` under `~/workspace/personas/main/` with `AGENTS.md`, `SOUL.md`, `USER.md`, `MEMORY.md`, and `HEARTBEAT.md`, cached by file mtime and rendered as positional Pi Durable prompt `section()`s so provider prompt caches stay warm. `USER.md` and `MEMORY.md` are withheld from non-owner roles on the shared default persona.

---

## 8. Durable Cron, Heartbeat & Structured Memory (M2)

- **Durable Cron & Proactive Heartbeat (`packages/agent/src/cron.ts`):**
  - `PhoenixCronTask` (`defineTask`, `background: true`) persists schedules in `CronJobsDoc` inside `agent.sqlite` and sleeps cleanly between runs via `runtime.sleepUntil()`.
  - Supports 5-field cron (`0 9 * * *`), `@hourly`/`@daily`/`@weekly`, and `@every <N><s|m|h|d>` intervals.
  - Submits prompts to an isolated job conversation with `notify: { taskId, key }` and parks on `SubmissionSettled`, persisting non-`HEARTBEAT_OK` output in the Telegram delivery queue under a stable cron run ID.
  - `HEARTBEAT.md` checks respect `heartbeat.quietHours` and skip empty checklists automatically.
- **FTS5 Structured Memory (`packages/agent/src/memory.ts`):**
  - Indexes `MEMORY.md` and `memory/YYYY-MM-DD.md` into `runtime/data/memory.sqlite` using Node's native `node:sqlite` FTS5 (`porter unicode61` tokenizer), re-indexing incrementally by `mtime:size` (a preserved-mtime rewrite is still noticed when the size moves) and reloading its map when `PRAGMA data_version` shows another connection rewrote the index.
  - Exposes `memory_search`, `memory_write`, and `memory_read` (`owner`-only), plus a `CompactionTask` `beforeCompact` hook that records a pre-compaction checkpoint in today's daily log.

---

## 9. Modular Packages, Hot-Loadable Plugins, MCP & Code Mode (M3)

- **Workspace Packages:**
  - `@pi-phoenix/core` — IPC protocol, `phoenix.config.json` schema/store, personas, RBAC roles, and FTS5 memory manager.
  - `@pi-phoenix/channel-telegram` — Grammy Telegram bridge decoupled via `PhoenixChannelRuntime`.
  - `@pi-phoenix/agent` — Pi Durable harness boot, durable cron, lifecycle tools, plugin loader, MCP bridge, and Code Mode.
  - `@pi-phoenix/watchdog` — Zero-dependency, root-owned Blue/Green supervisor & Web UI Dashboard.
- **Hot-Loadable Plugins (`packages/agent/src/plugins.ts`):** Discovers `.ts`/`.mjs`/`.js` files or folder modules under `~/workspace/plugins`, hot-reloading them live via `registry.install()` / `registry.uninstall()` without restarting.
- **MCP Stdio Bridge (`packages/agent/src/mcp.ts`) & Tool Search:** Connects configured stdio MCP servers (`mcp.servers` in `phoenix.config.json`), registers them as namespaced deferred Pi Durable extensions (`mcp__<server>__<tool>`), and pairs with `createToolSearchExtension()` so large toolsets stay deferred until needed.
- **Code Mode (`codemode.enabled` in `phoenix.config.json`):** Installs `createCodemodeExtension({ sandbox: new CodemodeSandbox(...) })` so the agent can execute crash-resumable QuickJS scripts orchestrating multiple tools in a single turn.
