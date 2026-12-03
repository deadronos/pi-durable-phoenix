# `@pi-phoenix/watchdog`

Zero-external-dependency supervisor, Blue/Green slot bootstrapper, and HTTP/SSE Control UI dashboard.

## Ownership

- **Process supervision** (`src/watchdog.ts`, `src/watchdog-{logs,process,status,transitions}.ts`, `src/state.ts`) — Supervises the active agent slot, tracks heartbeats, handles crash restarts, slot swaps, and rollbacks, and projects supervisor snapshots.
- **Blue/Green slot bootstrap** (`src/bootstrap.ts`) — Atomically seeds and activates Blue/Green slots from `/app` (copying `packages/{core,memory,channel-telegram,agent}`, `docs/`, `scripts/`, and `AGENTS.md`).
- **Control UI dashboard** (`src/dashboard.ts`, `src/dashboard-routes/*`, `src/dashboard-ui*.ts`, `src/ui/*`, `src/desktop-proxy.ts`) — Serves the dependency-free dashboard, SSE event stream, operational/config/backup/auth routes, allowlisted session read proxy, and noVNC/WebSocket desktop proxy.

## Strict Import Boundary

The watchdog must boot and serve the dashboard even when agent code or `node_modules` is broken:

- **Zero third-party runtime dependencies** (`package.json` has no `dependencies`).
- **Allowed runtime imports**: Node built-ins (`node:*`), files under `packages/watchdog/src/`, and `packages/core/src/node.ts` (via relative path). Its backup engine import reaches `packages/backups/src/index.ts` through another relative path; the watchdog import test checks the full graph for bare runtime specifiers.
- **Never import `@pi-phoenix/agent`** or any package outside that boundary.
- Enforced by `packages/watchdog/test/builtin-imports.test.ts`.

Watchdog source stays image-owned (`/app/packages/watchdog`, not copied into Blue/Green slots).

## Commands

- `pnpm --filter @pi-phoenix/watchdog typecheck`
- `node --test packages/watchdog/test/*.test.ts`

See [docs/agents/architecture.md](../../docs/agents/architecture.md) and [docs/agents/dashboard.md](../../docs/agents/dashboard.md) for details.
