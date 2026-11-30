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
