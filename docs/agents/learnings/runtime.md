# Learnings: Runtime

2026-11-30T19:55Z [sessions, retention tests]
In retention tests, `planSessionPrune().protected` lists active, system-owned, or explicitly kept sessions. A recent session can be ineligible for pruning without appearing in that list.

2026-12-01T19:20Z [sessions, scheduling, lease]
Symptom: a spawned subagent looked hung — `state: running`, `turns: 0`, lease held for minutes — although its generation task had already committed an answer (spawn …427531, generation terminal …474123, session row written …565059). Cause: background task phases only run when the foreground turn yields; the row stayed in the pre-`afterRun` state and held the lease across the wait, blocking the next worker as `waiting`. Fix (#50): record `phase` (`awaiting-run`/`queued`) on the session row and expose it in `/agents`, plus `subagent_lease_break` + `/agents lease --break` for a wedged holder. Lesson: don't read "state: running" as "making progress" — check the task's checkpoint in `tasks` or the new `phase` field before concluding anything is deadlocked.

2026-12-01T09:00Z [sessions, control UI]
The session key parser's 48-character suffix bound applies to a slug, while the stored subagent key also includes its prefix and possible deduplication suffix. The read adapter uses a bounded path-safe key grammar that includes these stored subagent keys.

2026-12-01T09:00Z [sessions, SSE]
A single valid transcript page can exceed the HTTP writable high-water mark. A false write result means backpressure. Keep the stream open and coalesce later frames until the connection drains.

2026-12-01T09:00Z [sessions, live output]
An incomplete model fragment or an already-truncated tool tail can omit delimiters needed for secret redaction. Stream activity metadata and display finalized output after redacting the committed entry.

2026-12-01T09:10Z [sessions, role scope]
A separate Telegram conversation could invoke model tools backed by the global delegation registry. Require the owner role for shared session tools and use the existing Telegram user-to-conversation map to reject calls from separate user conversations.

2026-12-02T06:05Z [credentials, boot hydration, opencode]
Symptom: every turn failed with `Provider is not configured: opencode-go` from a restart onward, while `pi auth check` answered `ready` and the dashboard still showed the model selected. Cause: `~/.local/share/opencode/auth.json` had been emptied (3-byte `{}` + newline, i.e. the dashboard's `clearOpenCodeAuth`), but the running agent had already hydrated the old key into `process.env` at boot, so it kept working for about an hour and the outage only appeared on the **next** restart. The pi CLI store (`~/.pi/agent/auth.json`) still held a valid key, which is why two "configured" answers disagreed. Fix: re-save via `POST /api/auth/opencode` (it restarts the slot). Lesson: credential files are read once at boot — check the file and the running generation before trusting either a "configured" label or a stale-looking agent. Resolution (#131/#132): one resolver (env → Phoenix's `auth.json` → the pi CLI store as a read-only fallback) reports the winning store plus a `sha256:<8 hex> len:<n>` fingerprint in `/status` and `/api/status`, and every set/clear appends a fingerprint-only line to `runtime/data/auth-audit.jsonl`, so the next occurrence has a cause on disk.
