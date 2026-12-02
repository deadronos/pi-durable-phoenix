# Learnings: Runtime

2026-12-02T14:29Z [durable]
Symptom: a subagent that finished its work and then failed to settle reported nothing — the owner saw
only a `failed` dashboard row, because `admitReport()` ran _inside_ the commit that threw and the
rollback took the admission with it.
Rule: a durable commit is atomic across documents, admissions and the task state — so any report a
failure path owes the owner must be admitted by a commit of its own, stored _before_ the accounting,
and must swallow its own error (a failure to report must never cost the accounting or mask the error
being reported). #150.
