# Architecture

For full rationale and state diagrams, see [docs/DESIGN.md](../DESIGN.md).

## Workspace Packages

- `packages/core` (`@pi-phoenix/core`) — Shared config (`phoenix.config.json`), RBAC roles, persona manager, IPC path helpers, atomic JSON helpers, SQLite FTS5 memory, audit/backup utilities, and deploy drift reporting (`deploy-report.ts`).
- `packages/channel-telegram` (`@pi-phoenix/channel-telegram`) — grammY Telegram bot adapter, commands (`/status`, `/deploy`, `/persona`, `/cron`, `/heartbeat`, `/memory`, `/plugins`, `/mcp`, `/config`, `/roles`, `/allow`, `/revoke`, `/steer`, `/abort`, `/compact`, `/reset`), and inline approval buttons.
- `packages/agent` (`@pi-phoenix/agent`) — Pi Durable agent runtime (`runtime.ts`), lifecycle tools (`src/tools/lifecycle.ts`: `phoenix_status`, `phoenix_sync_staging`, `phoenix_preflight`, `phoenix_request_swap`, `phoenix_request_rebuild`), durable cron/heartbeat, hot-loadable plugins, MCP stdio bridge, and approval gates.
- `packages/watchdog` (`@pi-phoenix/watchdog`) — Zero-external-dependency supervisor (`watchdog.ts`), Blue/Green slot seeder (`bootstrap.ts`), HTTP/SSE dashboard (`dashboard.ts`), and host allowlist. Stays root-owned in Docker so the agent cannot mutate its own supervisor.

## Blue/Green Slot Layout

The Watchdog runs the active agent from `runtime/current` (symlink to `runtime/slots/blue` or `runtime/slots/green`).

- Each seeded slot is a self-contained pnpm workspace containing:
  - `package.json` (private root with dev toolchain `@types/node`, `oxfmt`, `oxlint`, `typescript`, plus a `docs:check` script)
  - `pnpm-workspace.yaml`, `tsconfig.base.json`, `.oxlintrc.json`, `.oxfmtrc.json`, `.seeded`
  - `packages/{core,channel-telegram,agent}` (`src/`, `package.json`, `tsconfig.json`)
  - `AGENTS.md`, `docs/` and `scripts/` — the progressive-disclosure docs and drift check, copied so the agent editing a slot can read the guidance it is expected to maintain and run `pnpm docs:check` there (#22)
- Self-edits target the **inactive staging slot**; `phoenix_preflight` runs `pnpm -r typecheck`, `pnpm exec oxlint packages`, and `pnpm exec oxfmt --check packages` before `phoenix_request_swap`.
- On boot failure or missed heartbeat, Watchdog automatically rolls back to `lastKnownGoodSlot` and writes `rollback-notice.json`.

## Important Naming Distinction: Two `AGENTS.md` Files

- **Repo root `AGENTS.md`** (this repository): Coding-agent instructions for developing `pi-durable-phoenix`.
- **Persona `AGENTS.md`** (`personas/<name>/AGENTS.md` inside runtime/workspace): Runtime system-prompt instructions for the personal assistant persona. Do not confuse the two.
