# `@pi-phoenix/agent`

The Pi Durable agent runtime, bundled extensions, durable session/delegation state, and Phoenix tools.

## Ownership

- **Runtime composition** (`src/index.ts`, `src/runtime.ts`, `src/runtime/*`) — Boots the Pi Durable harness, wires `@pi-phoenix/memory` (paths, backups, ordered shutdown), manages conversations, Control UI admission, chat, and projection (`src/control-ui/*`), backups, heartbeats, and boot-notice recovery.
- **Sessions & delegation** (`src/sessions.ts`, `src/sessions/*`, `src/worktrees.ts`) — Owns durable session docs (`SessionsDoc`, `SessionLeaseDoc`, `SubagentReportsDoc`), subagent task admission/steering/closure, inter-session messaging (`message-policy.ts`), supervisor nudge/reclaim policy (`supervisor-policy.ts`), and per-session git worktrees.
- **Tools & authorization** (`src/tools/*`, `src/approvals.ts`, `src/untrusted.ts`) — Builds the tool registry with exposure policy, enforces the `beforeTool` role/approval gate (`roles.ts`), fences untrusted tool output in `afterTool`, and provides deploy, session, and messaging tools.
- **Deploy drift reporting** (`src/deploy-report.ts`, `src/deploy/`) — Owns bounded tree and Git comparisons and report assembly. Telegram formatting stays in the channel package; slot swaps, rebuild IPC, and host broker authorization remain at their host boundaries.
- **Bundled extensions** (`src/cron.ts`, `src/cron-task.ts`, `src/skills.ts`, `src/budget/*`, `src/desktop/*`, `src/decision-model.ts`, `src/mcp.ts`) — Durable cron/heartbeat scheduling, skills, periodic usage budgets, shared headless desktop controller/tools, decision-model provider adapters, and MCP stdio bridge.
- **Hot-loaded plugins** (`src/plugins.ts`, `src/hotzone.ts`) — Runtime-reloaded operator tools installed via `registry.install` while keeping approval enforcement, boot recovery, and deploy orchestration in the host.

## Deployment Note

Agent code runs inside Blue/Green slots seeded by `packages/watchdog/src/bootstrap.ts`. `packages/agent/test/slot-fixture.ts` verifies that slot-shipped packages never import `@pi-phoenix/watchdog`.

## Commands

- `pnpm --filter @pi-phoenix/agent typecheck`
- `node --test packages/agent/test/*.test.ts`

See [docs/agents/architecture.md](../../docs/agents/architecture.md) and [docs/agents/pi-durable-alignment.md](../../docs/agents/pi-durable-alignment.md) for extension and boundary rules.
