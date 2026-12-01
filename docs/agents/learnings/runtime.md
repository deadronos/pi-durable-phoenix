# Learnings: Runtime

2026-11-30T19:55Z [sessions, retention tests]
In retention tests, `planSessionPrune().protected` lists active, system-owned, or explicitly kept sessions. A recent session can be ineligible for pruning without appearing in that list.

2026-12-01T19:20Z [sessions, scheduling, lease]
Symptom: a spawned subagent looked hung — `state: running`, `turns: 0`, lease held for minutes — although its generation task had already committed an answer (spawn …427531, generation terminal …474123, session row written …565059). Cause: background task phases only run when the foreground turn yields; the row stayed in the pre-`afterRun` state and held the lease across the wait, blocking the next worker as `waiting`. Fix (#50): record `phase` (`awaiting-run`/`queued`) on the session row and expose it in `/agents`, plus `subagent_lease_break` + `/agents lease --break` for a wedged holder. Lesson: don't read "state: running" as "making progress" — check the task's checkpoint in `tasks` or the new `phase` field before concluding anything is deadlocked.

2026-12-01T09:00Z [sessions, control UI]
The session key parser's 48-character suffix bound applies to a slug, while the stored subagent key also includes its prefix and possible deduplication suffix. The read adapter uses a bounded path-safe key grammar that includes these stored subagent keys.

2026-12-01T09:00Z [sessions, SSE]
A single valid transcript page can exceed the HTTP writable high-water mark. A false write result means backpressure. Keep the stream open and coalesce later frames until the connection drains.

2026-12-01T09:00Z [sessions, Unix sockets]
libuv can truncate a filesystem socket name. Validate the full path in UTF-8 bytes before binding or probing for stale sockets.

2026-12-01T09:00Z [sessions, live output]
An incomplete model fragment or an already-truncated tool tail can omit delimiters needed for secret redaction. Stream activity metadata and display finalized output after redacting the committed entry.

2026-12-01T09:10Z [sessions, role scope]
A separate Telegram conversation could invoke model tools backed by the global delegation registry. Keep model-driven shared session access rooted in the primary owner and its workers, and use the existing Telegram user-to-conversation map to reject calls from separate user conversations.
