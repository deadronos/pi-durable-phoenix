# Learnings: Runtime

2026-11-30T19:05Z [tasks, registry, sessions]
Symptom: a `defineTask` created with `tx.createTask(...)` sat in the store and never ran — the session stayed `running` forever. Cause: the task **definition must be installed in the registry** (`defineExtension({ tasks: [task] })`) for the scheduler to resolve its kind; `tx.createTask` only records it. Fix (#37): install the `phoenix-subagent` extension right after building the task (the registry is mutable post-construction). Related gotcha: report delivery goes through `prompt()`, so a budget-stopped worker still produces one main-session model call — assert on `turns`/state, not on the global call count.

2026-11-30T19:35Z [sessions, requestId, warm-pool]
Symptom: the second run of the warm worker never settled. Cause: the submission `requestId` was derived from `key + turns`, and reusing a warm session resets `turns`, so the second run reused the first run's requestId — the harness deduplicated it and never ran the turn. Fix (#38): scope both the requestId and the `SubmissionSettled` signal key by `runtime.taskId`. Second gotcha: a conversation created without an explicit `model` fails its first run with `no_model`, so the warm worker must be created with the default model, not just a cwd.

2026-11-30T19:55Z [sessions, retention]
Note: the harness exposes no conversation-deletion API, so a retention "delete" can only drop the `SessionsDoc` row (and its queued reports) — the transcript stays in SQLite. Keep the wording honest in `/agents prune` output rather than implying storage is reclaimed. Also: `planSessionPrune`'s `protected` list means "excluded from pruning", not "recent" — a fresh session is simply not a candidate yet, which is easy to assert wrongly in tests.

2026-12-01T18:40Z [sessions, lease, ordering]
Symptom: after a subagent finished, `SessionLeaseDoc.holder` stayed set and the task never reached its terminal commit. Cause: `afterRun` awaited `onReport()`, which calls `prompt()` into the main session — and the main session was busy with the very turn that spawned the subagent, so delivery queued and the await blocked before `releaseLease`. Fix (#44): release the lease, run post-settle hooks and commit terminal first, then deliver the report fire-and-forget with error logging. Related: the budget gate is pre-turn, so one admitted run can overshoot its token budget (documented, not enforced mid-run).

2026-11-30T18:43Z [headless, readiness]
Symptom: a fresh idle headless container logged Ready, then repeatedly exited with code 0 while Docker reported healthy. Cause: unreferenced timers did not keep Node alive without Telegram polling, and the health endpoint only reflected dashboard availability. Fix (#26): keep the worker heartbeat referenced and require a fresh heartbeat from the live child for readiness. An unreadable heartbeat makes readiness fail immediately, but the supervisor waits until the stale deadline before killing the worker. Use atomic heartbeat writes in test fixtures too.

2026-11-30T19:27Z [mcp, stdio]
Symptom: a missing MCP executable crashed the worker, and multi-page servers exposed only the first page. The hand-written client missed the subprocess error event and protocol pagination. Pi MCP's stdio transport owns startup errors and its client walks tool-list cursors.

2026-11-30T19:27Z [boot, recovery]
A worker stopped after unlinking a delayed wake-up file had no work to recover. Persist the import receipt and task first, then acknowledge IPC. Store the deadline in the task and use a stable delivery ID per external message.

2026-11-30T19:29Z [hot-reload, esm]
A forced reload with unchanged mtime reused the same ESM URL, so Node kept serving cached code. A fresh import revision makes force effective. After a successful rename, retire the previous registry name so new calls resolve only the new extension.
