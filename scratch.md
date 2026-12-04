# Next Recommended Issue Batches

Prioritized execution phases for the comprehensive review issues (#240–#249). Batches are ordered by security impact and operational risk, and grouped to minimize merge conflicts.

---

## Phase 1 — Security & Input Hardening

Eliminate untrusted-content fence bypass, browser CLI flag injection, backup path traversal, and concurrent backup worker temp-file collisions.

- [x] **#240** — `security(core)`: remove `isMarkedUntrusted` short-circuit in `markUntrusted()` (or gate on explicit provenance) and add `--` before browser URL in `buildBrowserArgs()`. _(Merged in PR #251)_
- [x] **#241** — `security(backups)`: validate `options.stamp` against `/^[a-zA-Z0-9_-]+$/`, add `randomUUID()` to temp suffixes, and write temp manifests with `{ flag: "wx" }`. _(Merged in PR #250)_

**Execution note:** `#240` (`packages/core`) and `#241` (`packages/backups`) are completely disjoint and can run in parallel.

---

## Phase 2 — Agent Session Correctness & Concurrency

Fix subagent settlement/phase invariants, durable `SessionIo` routing, concurrency caps, prune races, and plugin reload serialization.

- [x] **#242** — `bug(agent)`: read `current.conversationId` before waiting in `afterRun` (don't wait on `ROOT_CONVERSATION_ID`), and guard settle-failure catch commit with task ownership + `isActive` + `normalizeSessionPhase`. _(Merged in PR #253)_
- [x] **#243** — `bug(agent)`: forward `(input, io)` in `createSessionsProxy` for `sendMessage`/`readInbox` and pass `io` to `sessionKeyForConversation`. _(Merged in PR #254)_
- [x] **#244** — `bug(agent)`: enforce `maxConcurrent` in `spawnWarmImpl`, re-check `!isActive(record.state)` inside `pruneSessionsImpl`'s commit, and serialize `PluginManager.reload()`. _(Merged in PR #252)_

**Execution note:** `#242`, `#243`, and `#244` touch mostly separate files under `packages/agent/src/sessions/` and `packages/agent/src/plugins.ts` and can be landed in one PR or sequentially.

---

## Phase 3 — Watchdog & Control Proxy Resilience

Prevent supervisor crashes from unhandled spawn/bind errors, validate `restart.flag`, and tighten Control UI proxy HTTP validation.

- [x] **#245** — `bug(watchdog)`: attach `child.once("error", ...)` in `spawnSlotChild()` and `startCli()`, add `.catch()` to `dashboard.start()`, and validate `flag.targetSlot` before `executeSwap()`. _(Merged in PR #259)_
- [x] **#246** — `bug(watchdog)`: reject malformed `content-length` with `400`, abort oversized `POST` bodies immediately with `413`, return `405` for unsupported methods on POST-only routes, fix `/desktop-foo` prefix match, and sync `docs/agents/dashboard.md`. _(Merged in PR #257)_

**Execution note:** Both are watchdog-only and ride the next image rebuild; `#245` (`watchdog.ts`, `opencode-auth-cli.ts`) and `#246` (`agent-control-proxy.ts`, `desktop-proxy.ts`, `docs/agents/dashboard.md`) are disjoint.

---

## Phase 4 — Telegram Channel Reliability & Redaction

Fix secret redaction/clamping on approval edits, long `/compact` replies, and infinite 4xx retry loops.

- [x] **#247** — `bug(telegram)`: wrap `result.summary` with `redactAndClamp` in approval callback `editMessageText`, switch `/compact` to `sendChunked`, and guard empty payloads / stop retrying permanent Telegram 4xx (`400`/`403`) errors in `drain()`. _(Merged in PR #258)_

**Execution note:** Self-contained in `packages/channel-telegram` and deploys by swap.

---

## Phase 5 — Core/Storage Edge Cases, Test Portability & Repo Hygiene

Clean up low-severity edge cases, macOS test portability, and leftover refactor artifacts.

- [x] **#248** — `bug(core,memory)`: hash serialized payload directly in `writeRebuildRequest()`, guard `process.loadEnvFile` with `env === process.env`, include `stat.size` in `PersonaManager` cache, and `mkdirSync` parent dir in `MemoryManager.writeNote()`. _(Merged in PR #256)_
- [x] **#249** — `chore(repo)`: `realpathSync` temp paths in `packages/agent/test/worktrees.test.ts` (fixes macOS `/var` → `/private/var` failures), delete unused `packages/core/src/backups.ts` shim, and remove duplicate `oxfmt`/`oxlint` devDependencies from `packages/agent/package.json`. _(Merged in PR #255)_

**Execution note:** `#248` and `#249` are small and can run in parallel or be combined.
