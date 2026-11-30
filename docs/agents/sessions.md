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

## Durable execution (P2)

Each spawned session is driven by a durable task (`phoenix.subagent`, registered through
`defineExtension({ tasks: [...] })` so the scheduler can resolve it):

- `run` — budget gate first (`budgetTokens` / `usdBudget` / `maxTurns`, falling back to the
  runtime defaults). Over budget → the session is marked `failed` with the reason, a report is
  queued, and **the model is never called**. Otherwise the task text is submitted with
  `notify: { taskId, key }` and the task sleeps on `SubmissionSettled`.
- `afterRun` — reads the settled answer, sums the conversation's `pi.usage` (`UsageDoc`) into
  `usedTokens` / `costUsd` / `turns`, marks the session `done` or `failed`, and writes a
  `SubagentReportsDoc` entry.
- `abort` — terminal (`aborted`).

**Reports** are delivered into `agent:main:main` as a `followUp` turn
(`🤖 Subagent <key> done: <summary>`), so the main session reacts in-band instead of a
separate notification stream. Delivery failures are logged, never fatal.

**Cost honesty:** a provider that reports tokens but no pricing leaves cost at `0`; the store
records `costKnown: false` and USD budgets are skipped rather than failing a healthy run.

**Budget scope (important):** the gate runs _before_ a turn, so a single run can overshoot — a
`budgetTokens: 1500` smoke run consumed 5 140 tokens because it was already admitted. Treat budgets
as "stop starting new turns", not as a hard cap on one turn's spend.

**Delivery ordering:** the lease is released and the task settles _before_ the report is delivered,
and delivery is fire-and-forget. Awaiting it inline parked the task and held the lease until the
main session's report turn drained.

**Concurrency:** at most `maxConcurrent` (default 3) subagents may be `running`/`waiting`;
further spawns are refused with a message telling the caller to close one first.

## Warm worker, compaction and the write lease (P3)

- **Warm worker** — `agent:main:subagent-worker` is a long-lived conversation (`kind: worker`) that
  successive tasks reuse via `subagent_spawn({ warm: true })`: the conversation (and its context)
  stays, only the task text and run bookkeeping reset. It is created lazily with the default model,
  the staging `cwd` and the same persona files; a busy worker refuses the spawn instead of queueing.
- **Compaction** — after a run settles, `maybeCompact()` compacts an _idle worker_ once the
  conversation passes an **absolute token threshold** (default 20 000; `budgetTokens` is _not_ used
  for this), never while `running`/`waiting` and never `main`. Compaction is recorded in
  `lastCompactedAt` and must not overwrite `lastSummary`/`lastError`, which stay the run's outcome.
  Other session kinds compact only when explicitly forced.
- **Staging write lease** — `SessionLeaseDoc` holds a single lease (`holder`, `expiresAt`,
  `renewedAt`), decided by the pure `decideLease()` rule. The task's `run` phase acquires it before
  submitting; a refused session becomes `waiting`, sleeps 15 s and retries. The lease is released on
  settle or abort, and expires on its own so a crashed holder cannot wedge the slot.
- **Persona discipline** — owner-role sessions other than `main` are refused `memory_*` tools and any
  `write`/`edit` inside the personas directory. Workers read persona files (prompt sections) and
  report back; only `main` writes them.

## Retention (P4)

`sessions.retention` in `phoenix.config.json` (hot-reloaded; defaults from `DEFAULT_SESSION_RETENTION`):

```json
{
  "sessions": {
    "retention": {
      "archiveAfterDays": 14,
      "deleteAfterDays": 90,
      "maxSessions": 100,
      "keep": ["agent:main:main", "agent:main:subagent-worker"]
    }
  }
}
```

- `planSessionPrune()` is a pure function: age gate (archive → delete), plus a size gate that
  archives the oldest survivors beyond `maxSessions`.
- **Never pruned:** `main`, the warm worker, anything `running`/`waiting`, and any key matching
  `keep` (simple globs, e.g. `agent:main:subagent-keep*`).
- Runs at boot (idempotent, non-fatal, one log line) and on demand: `subagent_prune` tool or
  `/agents prune [--dry-run]`.
- Archiving flips the row to `state: "archived"` and keeps it listable; deleting removes the row and
  its queued reports.
- **Known limit:** the harness has no conversation-deletion API, so "delete" removes session
  metadata only — conversation history stays in SQLite.

## Not yet

- Report batching window (currently one delivery per finished run).
- Cross-agent/cross-container session sync (deliberately out of scope).
