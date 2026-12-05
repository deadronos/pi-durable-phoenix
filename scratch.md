# Next Recommended Issue Batches

Follow-ups from the review of #240–#249. Start with backup integrity, then land the independent session and Telegram fixes. Finish with Control UI request handling.

## Batch 1 — Backup integrity and retention

- [ ] **[#260](https://github.com/deadronos/pi-durable-phoenix/issues/260) (P1)** — Protect published backup sets from failed retries and concurrent writers using the same stamp. Keep cleanup scoped to files owned by the failing run.
- [ ] **[#262](https://github.com/deadronos/pi-durable-phoenix/issues/262) (P2)** — Use one stamp contract for creation, listing, and retention. Keep existing timestamped sets discoverable.

Land #260 first. Both issues touch `packages/backups/src/index.ts`, so build #262 on the publication changes from #260.

## Batch 2 — Session retention and Telegram delivery

- [ ] **[#261](https://github.com/deadronos/pi-durable-phoenix/issues/261) (P2)** — Plan and apply session retention in the same commit, using current session rows. Return the actions applied.
- [ ] **[#263](https://github.com/deadronos/pi-durable-phoenix/issues/263) (P2)** — Keep Unicode code points intact when splitting long Telegram replies, including `/compact`.

These issues touch separate packages and can run in parallel.

## Batch 3 — Control UI HTTP responses

- [ ] **[#264](https://github.com/deadronos/pi-durable-phoenix/issues/264) (P3)** — Resolve control routes and allowed methods before checking the content type. Keep the JSON guard for supported mutations.
