# `@pi-phoenix/backups`

Shared Node-only SQLite backup engine used by the agent and watchdog.

- `src/index.ts` owns coherent backup sets, SQLite snapshots and integrity checks, manifests, listing, and retention.
- `src/worker.ts` runs the asynchronous snapshot path off the agent event loop.
- Audit event storage and deploy history reading remain in `@pi-phoenix/core`.

The watchdog imports the source entry point through `packages/core/src/node.ts` by relative path. Keep this package's transitive runtime imports limited to Node built-ins and relative paths; `packages/watchdog/test/builtin-imports.test.ts` walks this graph.
