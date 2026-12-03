# AGENTS.md — `pi-durable-phoenix`

Minimal entrypoint for coding agents. Read only the linked docs relevant to your task.

## Commands

- `pnpm check` — TypeScript 7 (`tsc --noEmit`), `oxlint`, and `oxfmt --check .`
- `pnpm test` — `node --test packages/*/test/*.test.ts`
- `pnpm docs:check` — Validate `AGENTS.md`, learnings format, doc-drift alerts, and consolidation thresholds

## Progressive Disclosure Map

Read the relevant file before editing that area:

- [docs/agents/tech-stack.md](docs/agents/tech-stack.md) — Runtime, TypeScript 7, Oxlint/Oxfmt, pnpm workspace, key libraries
- [docs/agents/architecture.md](docs/agents/architecture.md) — Package layout, Blue/Green slots, IPC files, watchdog, deploy broker (see [docs/agents/architecture-map.md](docs/agents/architecture-map.md) for diagrams)
- [docs/agents/sessions.md](docs/agents/sessions.md) — Session ownership, durable task phases, supervisor, messaging, worktrees, Control UI projections
- [docs/agents/dashboard.md](docs/agents/dashboard.md) — Watchdog Control UI architecture, routes, SSE/WebSocket proxies, auth/CSP guards
- [docs/agents/conventions.md](docs/agents/conventions.md) — Strict TS rules, atomic I/O, testing, branching/PR workflow
- [docs/agents/pi-durable-alignment.md](docs/agents/pi-durable-alignment.md) — **Read before adding a mechanism**: what Pi Durable already provides, what it deliberately does not, extend-vs-invent rules, PR questions
- [docs/agents/deploy-and-runtime.md](docs/agents/deploy-and-runtime.md) — Docker/Tailscale builds, slot resync, `NODE_ENV` gotchas, `/deploy` drift checks (see [docs/agents/deployment-architecture.md](docs/agents/deployment-architecture.md) for deploy lock & broker details)
- [docs/agents/learnings/README.md](docs/agents/learnings/README.md) — Per-topic timestamped learnings (`toolchain.md`, `runtime.md`, `deploy.md`)

## Standing Rules

1. **Keep docs in lockstep with code.** Whenever a PR changes architecture, toolchain, conventions, or deploy/runtime behavior, update the matching `docs/agents/*.md` file in the same PR. Run `pnpm docs:check` before opening a PR; if you notice docs drifting from code (or code drifting from docs), alert the user or fix it in the PR.
2. **Record non-obvious learnings.** When you hit a surprising bug, environment quirk, or failed assumption and solve it, append a timestamped entry to the matching topic file in `docs/agents/learnings/` (one ISO-8601 UTC timestamp line, followed by the concise symptom/cause/fix).
3. **Proactively offer consolidation.** Whenever you touch `docs/agents/learnings/` or `pnpm docs:check` reports a consolidation warning (a topic file reaches ≥ 8 entries, total learnings reach ≥ 15 entries, or an entry is > 30 days old), proactively offer to consolidate recurring patterns into the canonical `docs/agents/*.md` docs and prune promoted entries.
4. **Keep this file minimal.** Do not add detailed specs here — link to `docs/agents/` instead (enforced ≤ 80 lines by `pnpm docs:check`).
