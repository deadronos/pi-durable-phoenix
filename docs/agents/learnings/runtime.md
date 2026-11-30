# Learnings: Runtime

2026-11-30T15:40Z [telegram, grammY, approvals]
Running agent prompt handlers inline inside grammY's update loop blocked inline approval button callbacks and `/abort` until the active prompt finished, deadlocking owner-gated approvals. Fix: run prompt handlers detached from the grammY update loop, and replay pending durable approvals to Telegram once the handler attaches on boot (`4917fb2`, `bfdfc57`).

2026-11-30T17:35Z [telegram, redaction, live-progress]
Symptom: a turn showed only "⏳ Thinking…" for minutes, and any secret a tool echoed (env dumps, `git remote` with a token, `.env` greps) would have been posted verbatim once reasoning/tool output was surfaced. Cause: `formatLiveStatus()` discarded `ToolSlot.output`, and no redaction existed on the Telegram path. Fix (#23): stream the tool output tail into the live message, finalise the message on error instead of deleting it, and route every user-visible string through `redactText()`/`redactAndClamp()` **before** splitting or truncating. Gotcha: the assignment-pattern redactor must skip values already starting with `[redacted` or it re-masks its own output and breaks idempotency.
