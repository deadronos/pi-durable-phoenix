# Learnings: Runtime

2026-11-30T15:40Z [telegram, grammY, approvals]
Running agent prompt handlers inline inside grammY's update loop blocked inline approval button callbacks and `/abort` until the active prompt finished, deadlocking owner-gated approvals. Fix: run prompt handlers detached from the grammY update loop, and replay pending durable approvals to Telegram once the handler attaches on boot (`4917fb2`, `bfdfc57`).
