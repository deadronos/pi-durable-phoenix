# `@pi-phoenix/memory`

SQLite FTS5 memory index and Pi Durable memory extension.

## Entry Points

- `src/index.ts` (`@pi-phoenix/memory`) — Combined package exports.
- `src/storage.ts` (`@pi-phoenix/memory/storage`) — SQLite FTS5 index, markdown indexing, and source-revision tracking.
- `src/extension.ts` (`@pi-phoenix/memory/extension`) — Pi Durable extension registering `memory_search`, `memory_write`, `memory_read`, and the root-conversation `CompactionTask.beforeCompact` checkpoint hook.

## Boundary Rule

`@pi-phoenix/memory` owns storage and the Pi Durable extension contract. Path configuration, `memory.sqlite` backup registration, and ordered shutdown remain in `@pi-phoenix/agent`.

## Commands

- `pnpm --filter @pi-phoenix/memory typecheck`
- `node --test packages/memory/test/*.test.ts`

See [docs/agents/architecture.md](../../docs/agents/architecture.md) for workspace package rules.
