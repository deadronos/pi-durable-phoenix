# Deployment Architecture

This guide describes slot layout, host approval, and deployment feedback. Day-to-day Docker commands and runtime operations are in [deploy-and-runtime.md](deploy-and-runtime.md). The package map is in [architecture.md](architecture.md#workspace-packages); topology and sequence diagrams are in [architecture-map.md](architecture-map.md).

## Blue/Green Slot Layout

The Watchdog runs the active agent from `runtime/current` (symlink to `runtime/slots/blue` or `runtime/slots/green`).

- Each seeded slot is a self-contained pnpm workspace containing:
  - `package.json` (private root with dev toolchain `@types/node`, `oxfmt`, `oxlint`, `typescript`, plus a `docs:check` script)
  - `pnpm-workspace.yaml`, `tsconfig.base.json`, `.oxlintrc.json`, `.oxfmtrc.json`, `.seeded`
  - `packages/{core,memory,channel-telegram,agent}` (`src/` including nested feature modules, `package.json`, `tsconfig.json`)
  - `AGENTS.md`, `docs/` and `scripts/` — the progressive-disclosure docs and drift check, copied so the agent editing a slot can read the guidance it is expected to maintain and run `pnpm docs:check` there (#22)
- Self-edits target the **inactive staging slot**; `phoenix_preflight` runs `pnpm -r typecheck`, `pnpm exec oxlint packages`, and `pnpm exec oxfmt --check packages` before `phoenix_request_swap`.
- A candidate that fails before its first healthy heartbeat rolls back to `lastKnownGoodSlot` and writes `rollback-notice.json`. A stale heartbeat from an established slot triggers a restart. Readiness requires a fresh heartbeat from the live child in the current slot and generation.

## Deploy lock (#110)

`acquireDeployLock()` in `deploy/broker/lock.ts` (re-exported by `deploy/host-deploy-broker.ts`) admits one deploy at a time. `mkdir` is the
atomic primitive, but a directory cannot tell a crashed deploy from a running one, so the owner PID
is written inside it and a lock whose owner is gone is recovered.

The first version of that recovery had a race and it was not subtle: two brokers that both read the
same dead PID both removed the lock, and the second removal deleted the _first_ broker's fresh lock —
two owners, both rebuilding. So the rules are:

- **Steal and claim are one critical section** (`<lockPath>.recovery`, itself a `mkdir` mutex): the
  re-read, the removal, the `mkdir` and the owner write all happen while holding it. A contender that
  arrives in the window sees the mutex and _retries_; it never removes a lock it has not re-read
  under the mutex.
- **The steal is a `rename` into quarantine, not an in-place `rmSync`.** A `claim()` on the fast path
  can create the lock in the microseconds between the stealer's re-read and its mutation; deleting in
  place would remove a _live_ lock. The rename carries whatever is really there into
  `<lockPath>.stolen-<uuid>`, the stealer inspects that owner and puts a live one back.
- **Ownership is verified by reading `owner.json` back** after claiming, and a mismatch retries
  within the budget (`retryBudgetMs`, 2 s) instead of proceeding. A lock that already names our own
  PID is taken back rather than denied.
- **`release()` only removes a lock that still names its own PID** — an unconditional `rmSync` can
  delete a lock that was recovered from a broker that is merely slow.
- The mutex itself is recoverable (dead holder, or no owner file past the grace window), so a crash
  inside the critical section cannot block deploys forever.

`packages/watchdog/test/deploy-lock-race.test.ts` is the regression test: two real processes, 40
rounds, each starting from a lock left by a dead PID, both rendezvousing at the stale decision
through the `onDetectStale` test seam. The assertion is mutual exclusion — `acquire`/`release` must
alternate. Before the fix it reported **99 double-holds in 200 rounds** (14/40 at the default
count); after it, 0 (3 × 200 rounds during the review fix).

## Deploy feedback and command discoverability (#93)

Three operator-facing rules, all from the UX review:

- **Teardown cannot change the exit code.** A swap is requested by exiting with `SWAP_EXIT_CODE` (42);
  anything that throws during shutdown used to become exit 1, which the watchdog reads as a crash — so
  the deploy silently did not happen (#88). Each teardown step is now individually guarded, and the
  fatal-error handler honours the exit code chosen by `shutdown()`.
- **A crash restart is announced.** `handlePostBootNotices` compares `last-crash.log` mtime against a
  marker and sends `♻️ Restarted after a crash (gen N): <first line>` once — but not when a rollback
  notice already explains the same crash.
- **Commands are discoverable.** `setMyCommands` publishes the everyday set to the phone's ☰ menu at
  boot, and `/help` prints the full grouped list; before this, 23 commands existed with an empty menu
  and the only list lived in agent docs.
- **One command table (#121).** `TELEGRAM_COMMAND_GROUPS` is exported and every registration goes
  through a `command()` wrapper that records the name on the bridge (`registeredCommands()`), so
  `packages/channel-telegram/test/commands.test.ts` fails if anything advertised lacks a handler — the
  `/rebuild` menu entry was silently dropped for exactly that reason. The handlers live in
  `src/commands/*` (`context.ts` passes the bridge's deps), the view renderers in `src/format/*`, and
  `telegram.ts` is now a re-export barrel; `test/surface.test.ts` pins the pre-split `/help` text,
  command order, `Usage:` lines, `/status` and `/agents` output and the approval callback data
  (#122). `/start` and `/status` share
  `formatStatusLines()` (slot/staging, PID, hot zone, model, compaction, config health, tool exposure,
  thinking, tool usage, backups), and `/agents prune` reuses `formatSessionPrunePlan()`.
- **Nothing is silently dropped.** An unknown slash command replies `Unknown command. Try /help.`,
  and a middleware catches handler exceptions (`/deploy`, `/skill`, …) and replies with a redacted
  message instead of only logging to stderr. UI strings are plain text — no `parse_mode` — so a
  backticked tool name or `*bold*` cannot render literally. `sendChunked()` spaces chunks and honours
  a 429 `retry_after`; live progress holds one in-flight send with a trailing-edge flush.

Progress lines carry an elapsed clock (`turn 3 · 5m 12s`) so a slow turn is visibly slow, and tool
names are no longer wrapped in backticks (no `parse_mode`, so they rendered literally).
