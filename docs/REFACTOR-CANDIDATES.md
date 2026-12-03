# Refactor candidates

Pruned on 2026-12-03 after completing the 2026-12-02 modularization pass (dashboard client/styles/routes, deploy broker, Phoenix config, sessions lifecycle, skills, deploy report, OpenCode auth, Control UI projection, cron, memory package extraction, and shared atomic I/O / config-rules / bounded-bytes / `readJson` helpers).

## Remaining large files (≥ 550 lines)

| File                                                                          | Lines | Notes                                                                                                                                                                                        |
| ----------------------------------------------------------------------------- | ----: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Watchdog supervisor](../packages/watchdog/src/watchdog.ts)                   |   712 | Snapshot projection already extracted to `watchdog-status.ts`. Keep child exits, freshness checks, restart, and rollback transitions together until lifecycle tests warrant a further split. |
| [Agent runtime](../packages/agent/src/runtime.ts)                             |   664 | Composition root over `runtime/*`. Defer further splitting unless startup wiring develops a cohesive feature-specific block.                                                                 |
| [Sessions browser view](../packages/watchdog/src/ui/client/views/sessions.js) |   618 | Candidate to separate transcript rendering/comparison from search and selection while keeping page history and request cancellation under one owner.                                         |

## Remaining minor follow-ups

- **Host broker atomic writer:** `deploy/broker/files.ts` intentionally keeps its own `writeJsonAtomic` so the host-side broker stays standalone without importing workspace packages.
- **Large test files:** `packages/agent/test/session-supervisor.test.ts`, `packages/watchdog/test/dashboard.test.ts`, `packages/agent/test/sessions.test.ts`, and `packages/agent/test/session-continue.test.ts` can be split opportunistically alongside future behavior changes.
