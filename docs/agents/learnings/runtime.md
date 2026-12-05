# Learnings: Runtime

2026-12-02T14:29Z [durable]
Symptom: a subagent that finished its work and then failed to settle reported nothing — the owner saw
only a `failed` dashboard row, because `admitReport()` ran _inside_ the commit that threw and the
rollback took the admission with it.
Rule: a durable commit is atomic across documents, admissions and the task state — so any report a
failure path owes the owner must be admitted by a commit of its own, stored _before_ the accounting,
and must swallow its own error (a failure to report must never cost the accounting or mask the error
being reported). #150.

2026-12-02T14:55Z [durable]
A SIGKILL after an unsafe tool writes a side effect can leave no result even though the effect
occurred. Pi Durable's persisted execution intent suppresses replay by default and emits the
interrupted diagnostic. Use that result for recovery reporting. Mark only genuinely replay-safe
tools as safe. #147.

2026-12-02T15:29Z [durable]
The harness usage document keeps the latest cumulative counters, so a period total cannot be
recovered by reading older document revisions. Budget snapshots need a persisted baseline and
must mark unattributable time at startup and rollover as partial. #129.

2026-12-05T00:32Z [telegram]
A long Telegram reply can contain unpaired surrogates after splitting, even when the input is
well-formed. The fallback limit counts UTF-16 code units, so a supplementary code point can cross
that boundary. Move the entire code point to the following chunk in that case. #263.
