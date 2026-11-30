# Sessions & Subagents

One harness runs many **sessions**. A session is a conversation plus a row in the durable
`SessionsDoc` store — not a process. That keeps restart semantics free: conversations and
tasks already survive swaps and container rebuilds.

## Keys

OpenClaw-compatible, so they read the same across tools:

```
agent:main:main                     the owner conversation (this agent)
agent:main:subagent-worker          reserved warm worker (P3)
agent:main:subagent-<slug>          one per delegated task
agent:main:subagent-<slug>-2        dedupe suffix
```

`parseSessionKey()` accepts `^agent:([a-z0-9][a-z0-9-]{0,31}):([a-z0-9][a-z0-9-]{0,47})$`.
Slugs are derived from the task text (`slugifySessionName`, ≤6 words, ≤40 chars).

## Store

`SessionsDoc` (`packages/core/src/sessions.ts`) is session-scoped, checkpointed never:

| field                                                       | meaning                                      |
| ----------------------------------------------------------- | -------------------------------------------- |
| `key`, `conversationId`, `parentKey`                        | identity and lineage                         |
| `kind`: `main` / `worker` / `task`                          | reporting and policy                         |
| `state`: `idle` / `running` / `waiting` / `done` / `failed` | cheap listing without loading a conversation |
| `title`, `persona`, `model`                                 | human labels and routing                     |
| `createdAt`, `updatedAt`, `lastSummary`, `lastError`        | the "what happened" trail                    |

`ensureMain()` records the root conversation as `agent:main:main` at boot.

## Operations (P1)

| tool               | command                  | behaviour                                                                    |
| ------------------ | ------------------------ | ---------------------------------------------------------------------------- |
| `phoenix_sessions` | `/agents`                | list from the store only — no conversation is loaded                         |
| `subagent_spawn`   | —                        | creates a conversation + row, then submits the task; **returns immediately** |
| `subagent_steer`   | `/agent <key> <message>` | `whenBusy: "steer"` into the running session                                 |
| `subagent_close`   | —                        | aborts the conversation and marks the row `done`                             |

Subagents are created `ownerless`, with `cwd` = staging slot, role `owner` (so they may edit
code) and a tool filter that removes `phoenix_request_swap` / `phoenix_request_rebuild` —
**only `main` deploys**.

## Decisions (owner-confirmed 2026-11-30)

1. **Scope: this container.** No cross-agent session sharing with the OpenClaw fleet.
2. **Budget units: tokens _and_ USD.** Providers that expose no pricing must not break a run;
   enforcement falls back to tokens only (`cost: unknown`).
3. **Sessions are durable by default**, with configurable retention: age gate _and_ size gate,
   plus a `keep` allowlist (see the archival issue).
4. **Workers are slim but share the same persona files** so personality does not drift —
   workers read `AGENTS.md`/`SOUL.md`/`USER.md`/`MEMORY.md`; only `main` writes them.

## Not in P1 (later phases of the milestone)

- Durable task execution, token/USD budgets, `maxTurns`, concurrency cap, report delivery (P2).
- Warm worker pool, compaction policy, staging write lease (P3).
- Retention/archival/pruning (P4).

Until P2 lands, a subagent's `state` is only advanced by `spawn`/`close` — it is not observed
from the run lifecycle, and reports do not come back automatically.
