# Learnings: Runtime

2026-11-30T15:40Z [telegram, grammY, approvals]
Running agent prompt handlers inline inside grammY's update loop blocked inline approval button callbacks and `/abort` until the active prompt finished, deadlocking owner-gated approvals. Fix: run prompt handlers detached from the grammY update loop, and replay pending durable approvals to Telegram once the handler attaches on boot (`4917fb2`, `bfdfc57`).

2026-11-30T17:35Z [telegram, redaction, live-progress]
Symptom: a turn showed only "⏳ Thinking…" for minutes, and any secret a tool echoed (env dumps, `git remote` with a token, `.env` greps) would have been posted verbatim once reasoning/tool output was surfaced. Cause: `formatLiveStatus()` discarded `ToolSlot.output`, and no redaction existed on the Telegram path. Fix (#23): stream the tool output tail into the live message, finalise the message on error instead of deleting it, and route every user-visible string through `redactText()`/`redactAndClamp()` **before** splitting or truncating. Gotcha: the assignment-pattern redactor must skip values already starting with `[redacted` or it re-masks its own output and breaks idempotency.

2026-11-30T17:45Z [restart, wake-up, durable]
Symptom: work that needed to happen _after_ a self-swap/rebuild could not be scheduled — the process exits within ~350 ms of requesting a restart, so nothing queued in memory survives. Cause: `handlePostBootNotices()` only knew how to run a turn for rollbacks; there was no generic "run this after boot" affordance (cron is recurring, and a queued `followUp` input can be consumed by the dying process). Fix (#31): `phoenix_queue_wakeup` writes `runtime/data/wake-up.json`; the boot notice path consumes it last (after rebuild/swap notices so the turn sees fresh state), deletes it, and prompts with `requestId: wakeup:<requestedAt>`.

2026-11-30T18:10Z [hot-reload, esm, registry]
Symptom: every agent-authored tool edit required a blue/green swap even though `PluginManager` had been hot-reloading modules for weeks. Cause: tool code lives in `packages/agent/src/**`, imported once at boot. Fix (#33): `HotZone` re-imports `<liveDir>/packages/agent/src/hot/*` with `?v=<mtime>` cache-busting, short-circuits on unchanged mtime, and relies on `Registry.install()` replacing by extension name (a same-name reload cannot duplicate tools). Gotchas: ESM never unloads, so hot modules must be stateless; and a broken module must not break the agent, so import failures keep the previous version installed and surface in `phoenix_status.hotZone.errors`.
