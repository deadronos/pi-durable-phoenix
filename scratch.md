# Next Recommended Issue Batches

Prioritized execution batches for the review issues tracked under umbrellas #111, #115, #119, and #124. Batches are ordered by security/stability risk and to minimize merge conflicts (bugfixes and perf before structural refactors).

---

## Batch 1 — P0 Security & Crash-Proofing (Umbrella #111)

Eliminate external attack surfaces, Watchdog supervisor crashes, secret leaks, and Tailscale deploy regressions first.

- [x] **#107** — `security(watchdog)`: enforce auth/origin/host on WebSocket upgrade, add HTTP security headers, guard `handleRequest`/stream errors, fix `desktop-proxy.ts` backpressure & 502-after-101.
- [x] **#108** — `security(desktop)`: add `--` delimiter & keysym allowlist to `xdotool`, `mkdirSync(stateDir)` before spawning daemons, redact typed text in action log, add runner timeouts.
- [x] **#109** — `security(redaction)`: scrub sensitive keys in `/config` (including ≤7-char VNC/MCP secrets), fix `redact.ts` occurrence/ordering/masking bugs, redact error logs.
- [x] **#110** — `bug(deploy)`: preserve Docker Compose overlays (`COMPOSE_FILE`) in `host-deploy-broker.ts`, add PID stale-lock recovery & request byte cap, fix Tailscale/Dockerfile comments.

**Execution note:** `#107`, `#108`, and `#110` touch disjoint packages and can be worked in parallel; `#109` is small and can run alongside.

**Status: ✅ done** — one PR (#125, merge `5be368b`), reviewed by an independent read-only reviewer, which found a P1 _inside_ the fix (stale-lock recovery could hand the deploy lock to two processes; reproduced 26/40, regression test fails on the pre-fix code). Live in the image from gen 40.

---

## Batch 2 — P0/P1 Agent Runtime & Authorization Correctness (Umbrella #115)

Fix durable task idempotency, state-loss bugs, concurrency races, and role/path boundaries.

- [x] **#113** — `bug(agent)`: fix `flushToolUsage` lifetime counter wipe, scope `LoopGuard` per `conversationId`, fix `showThinking: "final"` (`answer?.model?.[0]`), detach `handlePostBootNotices()` from fatal boot exit.
- [x] **#112** — `bug(agent)`: fix `control-ui-chat-task.ts` stuck `admit` & post-commit mirror loss, wire `hotZone.reload()`/`configure()`/`withOriginMarker()` for browser prompts, scope `live.approvals` per conversation.
- [x] **#114** — `security(roles)`: stop misclassifying browser chats/cron as subagents, add `realpathSync()` to `isWithinDir()`, gate `mcp__*`/plugin/hot tools to `owner`, fix subagent `maxTurns`/`spawnWarm`/`steer`.

**Execution note:** Land `#113` before `#112` (both touch `packages/agent/src/runtime.ts`); `#114` can run in parallel.

**Status: ✅ done** — deployed on slot blue gen 42 (PR #134, merge `85cf650`). #112 shipped (#127, merge `7d0bd1a`); its review round found three P2s, including a role that was re-read inside the task and defaulted to `owner` for a guest's browser turn. #113 and #114 are implemented in PR #134, one commit per finding, each with a test that fails on the pre-fix code. Two findings were already fixed and are reported rather than re-fixed: subagent `steer` on a finished session (#130) and `spawnWarm`'s `turns`/`inFlightTools`/`nudges` reset (#130).

---

## Batch 3 — P1 Operator UX & Usability (Umbrella #124)

Fix broken user-facing controls and command drift before refactoring the UI and Telegram modules.

- [x] **#120** — `bug(ui)`: fix Chat `<details>` tool output, independent desktop region collapse, per-session draft restoration, `<dialog>` new chat, bootstrap auto-retry, hide unwired Settings/placeholder rails, fix mobile 1-col nav & a11y.
- [x] **#121** — `bug(telegram)`: fix broken `/rebuild` menu command, reconcile `/start`/`/status`/`/help`/`README.md`, add unknown-command & error replies, fix raw Markdown, surface suppressed `deploy-report.ts` warnings.

**Execution note:** `#120` (`packages/watchdog`) and `#121` (`packages/channel-telegram` + `packages/core`) are completely disjoint and can run in parallel.

**Status: ✅ merged** — PR #137, merge `b57b8c0`. `#121` deploys by swap; `#120` is watchdog code and needs the next image rebuild. The first session on this batch died at its turn limit mid-`#120`; a second session inherited the branch, audited it item by item, finished `#121`, and the review round (a third session, which also died at its limit — findings salvaged from the durable store) closed four holes: the false "README derives from the table" claim, an infinite 30 s bootstrap retry on a rejected token, auto-scroll yanking the reader mid-stream, and inline error paths bypassing redaction.

---

## Batch 4 — P1 Performance & Resource Bounds (Umbrella #119)

Remove event-loop stalls, SQLite contention, memory/ESM leaks, and UI log thrashing.

- [x] **#116** — `perf(storage)`: offload SQLite backups off main thread, remove duplicate `integrity_check`, fix hyphenated `stampOf()` & partial-set cleanup, add WAL/`busy_timeout`/statement caching to `memory.ts` & `delivery.ts`.
- [x] **#117** — `perf(agent)`: key `SkillManager`/`PluginManager` ESM imports by `mtimeMs`, reject impossible cron dates (`0 0 31 2 *`), parallelize preflight/MCP/git-diff, hoist regexes & serialize `ApprovalManager.reconcile()`.
- [x] **#118** — `perf(watchdog)`: batch SSE log appends with `requestAnimationFrame`, replace `JSON.stringify` diffing in Sessions, cache `lastCrashLog`, tail-read audit log, fix $O(N^2)$ WebSocket framing & add gzip/ETag.

**Execution note:** `#116`, `#117`, and `#118` are largely disjoint and can run in parallel once Batch 3 lands.

**Status: #116 and #117 ✅ merged** — PR #138, merge `216ce40`, 495 tests. `#118` is deliberately excluded: it is watchdog code and rides the next image rebuild. The review round found no P0 but two P1s worth the round: a backup set was not atomic and the manifest was never read, so a worker killed mid-copy left members that **counted for retention and reported as healthy** (now temp-named and renamed only when complete, and a stamp without a manifest is not listed or retained); and the "4× faster memory search" measured a cold-reindex baseline the pre-fix code never ran — the real win is ~15 µs of a ~425 µs call (~4 %), which the PR now says instead.

---

## Batch 5 — P2 Structural Modularity & CI/Docs Hardening (Umbrella #124)

Lock in stricter tooling/docs checks and pay down structural debt once active bugfixes have landed.

- [~] **#123** — `chore(ci,docs)` _(in progress)_: enable `oxlint --deny-warnings`, extend `tsconfig.base.json` in `packages/agent`, add `shellcheck` to CI, harden `writeJsonAtomic` (`randomUUID` + `wx`), tighten `phoenix-config.ts`, consolidate `docs/agents/learnings/`.
- [~] **#122** — `refactor(modularity)` _(criteria 1/2/4 done in #148; god-file splits open)_: extract Watchdog Control UI JS/CSS into typechecked/linted assets, deduplicate Chat/Sessions control client, split `runtime.ts`, `telegram.ts`, `sessions.ts`, and `tools/lifecycle.ts`.

**Execution note:** Land `#123` first so strict lint/TS checks protect the `#122` refactor.

**Status:** `#123` ✅ merged — PR #146, merge `53b5dcf`, 587 tests, `pnpm check` now **0 warnings / 0 errors** and `learnings/` consolidated 14 → 0. The review round's P2s were fixed rather than deferred, including the one that mattered: the dashboard's config PUT accepted values the agent's schema rejects, so the editor could store a file the agent then discarded **wholesale**. `#122` is being sliced: Control UI assets first (watchdog-only), then the god-file splits (one file per PR, not one PR).
