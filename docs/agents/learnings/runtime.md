# Learnings: Runtime

2026-11-30T19:55Z [sessions, retention tests]
In retention tests, `planSessionPrune().protected` lists active, system-owned, or explicitly kept sessions. A recent session can be ineligible for pruning without appearing in that list.

2026-12-01T19:20Z [sessions, scheduling, lease]
Symptom: a spawned subagent looked hung — `state: running`, `turns: 0`, lease held for minutes — although its generation task had already committed an answer (spawn …427531, generation terminal …474123, session row written …565059). Cause: background task phases only run when the foreground turn yields; the row stayed in the pre-`afterRun` state and held the lease across the wait, blocking the next worker as `waiting`. Fix (#50): record `phase` (`awaiting-run`/`queued`) on the session row and expose it in `/agents`, plus `subagent_lease_break` + `/agents lease --break` for a wedged holder. Lesson: don't read "state: running" as "making progress" — check the task's checkpoint in `tasks` or the new `phase` field before concluding anything is deadlocked.
