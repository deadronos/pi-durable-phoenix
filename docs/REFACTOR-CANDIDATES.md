# Refactor candidates

Pruned on 2026-12-03 after completing the 2026-12-02 modularization pass (dashboard client/styles/routes, deploy broker, Phoenix config, sessions lifecycle, skills, deploy report, OpenCode auth, Control UI projection, cron, memory package extraction, shared atomic I/O / config-rules / bounded-bytes / `readJson` helpers, plus #220 `watchdog.ts`, #221 `runtime.ts`, and #222 `sessions.js`).

## Remaining large files (≥ 550 lines)

None — all tracked large source files from the 2026-12-02 pass are now under 550 lines.

## Remaining minor follow-ups

- **Host broker atomic writer:** `deploy/broker/files.ts` intentionally keeps its own `writeJsonAtomic` so the host-side broker stays standalone without importing workspace packages.
- **Large test files:** `packages/agent/test/session-supervisor.test.ts`, `packages/watchdog/test/dashboard.test.ts`, `packages/agent/test/sessions.test.ts`, and `packages/agent/test/session-continue.test.ts` can be split opportunistically alongside future behavior changes.
