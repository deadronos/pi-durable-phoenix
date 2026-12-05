# Sessions & Subagents

One harness runs many **sessions**. A session is a conversation plus a row in the durable
`SessionsDoc` store — not a process. That keeps restart semantics free: conversations and
tasks already survive swaps and container rebuilds.

## `state` vs `phase` (invariant, #52)

`state` is the lifecycle and is authoritative: `idle | running | waiting | done | failed | interrupted | archived`.
`phase` is the _live_ parked position of a busy session, and its only legal value today is
`awaiting-run` (spawned, has not submitted yet).

**Invariant:** `phase !== null` ⇒ `state ∈ {running, waiting}`. A phase must never outlive the
transition that settles a session.

Enforcement, in one place each:

- `normalizeSessionPhase(record)` (`packages/core/src/session-contract.ts`) clears a phase whose state is
  not busy. Every terminal write path calls it — the task settle commit, the budget stop, abort,
  prune/archive, `close()`, and `SessionManager.updateState()` (so future callers are covered
  without thinking about it).
- `normalizeSessionPhases(sessions)` repairs a whole store; the runtime runs it once at boot
  (`sessionManager.normalizePhases()`) and logs how many rows it had to fix. Idempotent — a clean
  store writes nothing.

Readers must not infer activity from `phase`; use `state`. The harness task checkpoint
(`SubagentCheckpoint.phase = "run" | "afterRun"`) is the _source of truth_ for where a background
task actually sits — the session row is a projection of it, denormalised so `/agents` needs no
per-row task lookup. `/agents` renders the position as prose (`running (parked at turn boundary)`)
rather than leaking the raw token, and shows nothing extra for settled rows.

History: before #52, `phase` was written once at spawn and never cleared, so finished sessions
kept `phase: "awaiting-run"` forever. The retired `"queued"` phase value was never written by any
code path and has been removed from the type.

## Keys

OpenClaw-compatible, so they read the same across tools:

```
agent:main:main                     the owner conversation (this agent)
agent:main:subagent-worker          reserved warm worker (P3)
agent:main:subagent-<slug>          one per delegated task
agent:main:subagent-<slug>-2        dedupe suffix
agent:main:chat-<slug>              independent Control UI chat
```

`parseSessionKey()` accepts `^agent:([a-z0-9][a-z0-9-]{0,31}):([a-z0-9][a-z0-9-]{0,47})$`.
Slugs are derived from the task text (`slugifySessionName`, ≤6 words, ≤40 chars).

## Store

`SessionsDoc` (`packages/agent/src/sessions/state.ts`) is session-scoped, checkpointed never:

| field                                                                                    | meaning                                      |
| ---------------------------------------------------------------------------------------- | -------------------------------------------- |
| `key`, `conversationId`, `parentKey`                                                     | identity and lineage                         |
| `kind`: `main` / `worker` / `task` / `chat`                                              | reporting and policy                         |
| `state`: `idle` / `running` / `waiting` / `done` / `failed` / `interrupted` / `archived` | cheap listing without loading a conversation |
| `title`, `persona`, `model`                                                              | human labels and routing                     |
| `createdAt`, `updatedAt`, `lastSummary`, `lastError`                                     | the "what happened" trail                    |

`ensureMain()` records the root conversation as `agent:main:main` at boot.

Ownership (#211): the durable docs, lease and retention decisions, message guardrails and
supervisor decisions live with the agent operations in `packages/agent/src/sessions/`
(`state.ts`, `message-policy.ts`, `supervisor-policy.ts`). `packages/core/src/session-contract.ts`
keeps only the shared row/identity types and pure state helpers, and
`core/src/session-supervisor.ts` keeps the supervisor config plus `sessionIsWedged`, because the
Telegram channel and the dashboard render those without importing agent code.

## Control UI read projection

The Sessions page projects main and stored Phoenix session rows using the same lifecycle state and
phase normalization as the runtime. It exposes public session keys and parent keys, model, timestamps,
summary, failure, accounting and budget fields. The structured response omits internal conversation
and task IDs and raw model records. A stable public alias replaces a stored key when it contains a
recognizable secret or is unsafe to route. Unknown keys and missing conversations return HTTP 404.
The view shows turn accounting for workers and tasks.

The dashboard reads the primary owner conversation and shared delegation records. Separate Telegram
user conversations stay outside that registry. Agent tools that access shared sessions require the
owner role and reject calls from separate Telegram conversations. Telegram operators with the owner
role can still use
`/agents` and `/agent`. A message explicitly steered through `/agent` becomes part of that worker's
shared transcript. Older delegation rows can also predate the model-tool restriction.

Transcript pages contain up to 50 entries in conversation order. Use the preceding page's
`nextBefore` value to request older messages. The cursor is an exclusive entry position within the
selected conversation. The projection redacts text before bounding it and emits channel labels
such as Telegram, cron or subagent when attribution is available. Legacy messages can have unknown
provenance. Live events show activity and tool state, including pending approval request IDs.
Committed transcript entries carry the redacted output.

## Control UI chat (Phase C)

`Shared Main` is `agent:main:main`: one Pi Durable conversation admitted from both the browser and
Telegram. It is not a second transcript store, and the browser never owns conversation state.

- A browser prompt is a durable task (`phoenix.control-ui-chat`) with two checkpoints: `admit`
  resolves the conversation and records the request, `settled` reads the answer and mirrors it.
  Both phases always commit a state: a missing conversation settles the record and ends the task
  `failed`, and an admission that already exists is adopted (already settled) or ends the task
  `aborted` rather than waiting on a settlement memo that reaches its owner, not this task. A phase
  that returned without durable progress would fault, which is how a prompt used to be lost.
- The owner mirror runs **before** the terminal commit, so a crash in that window replays the
  mirror on the rerun instead of dropping it. The `web:<requestId>:<role>` delivery ID keeps the
  replay from duplicating a Telegram message, and a task memo stops the rerun from calling the sink
  twice; a sink that throws is reported and did not cost the answer, which is already in the
  transcript.
- A browser turn is configured exactly like `runtime.prompt()`: the hot zone reloads, the
  conversation's agent change (model, thinking level, cwd, `maxTurns`) is re-synced from the
  hot-reloaded config, the heartbeat cron job is synced, and the admission carries the `#76` origin
  marker plus a `phoenix.channel_input` entry naming the channel and the role.
- `ControlUiPromptDoc` is the dedupe boundary: one `requestId` admits one turn. A retry with the
  same ID returns the original task instead of admitting again. The document is bounded: settled
  records are kept for the newest 200 and for seven days (whichever ends first), in-flight ones are
  never pruned, and both enqueue and settle prune.
- Busy sends default to `whenBusy: "followUp"`. Steering is explicit (`mode: "steer"`) and goes
  through the same task, so it also survives a slot restart.
- `abort`, `compact` and approval decisions resolve a `SessionRecord.conversationId` server-side;
  the browser never supplies a raw conversation ID. A prompt resolves its key through the same
  public alias the projection serves, so a session whose stored key is sensitive or unsafe to route
  is still writable from the Chat workspace.
- Approvals are one session-scoped document, but the live view shows one conversation: `live.approvals`
  carries only approvals whose tool task is in that conversation's live state, and the document is
  observed rather than polled, so an approval that arrives while the stream is open still reaches it.
- Independent browser chats are `kind: "chat"` rows created by `SessionManager.createChat()`
  (`PhoenixRuntime.createChatSession()`). They get an owner conversation with deploy tools removed,
  a deterministic title from the session name, and no durable task; they are never mirrored to
  Telegram.
- A settled Shared Main turn mirrors its input (`web:<requestId>:input`) and final answer
  (`web:<requestId>:output`) to the authenticated owner Telegram chat only, after redaction. Stable
  IDs make delivery retries idempotent; Telegram-origin turns are never echoed back.
- Reconnect rebuilds the view from the projection (`snapshot`, `session`, `transcript`), so a
  reloaded page reconstructs the same conversation from Pi Durable instead of browser memory.
- When the agent adapter is unavailable the proxy returns 503 and the Chat workspace keeps the last
  valid projection visible with a reconnecting status; drafts stay local until a send succeeds.

## Operations (P1)

| tool                | command                  | behaviour                                                                        |
| ------------------- | ------------------------ | -------------------------------------------------------------------------------- |
| `phoenix_sessions`  | `/agents`                | list from the store only — no conversation is loaded                             |
| `subagent_spawn`    | —                        | creates a conversation + row, then submits the task; **returns immediately**     |
| `subagent_steer`    | `/agent <key> <message>` | `whenBusy: "steer"` into the running session                                     |
| `subagent_continue` | `/resume <key>`          | a `continue` run on a paused session's context, with a fresh round window (#141) |
| `subagent_close`    | —                        | aborts the conversation and marks the row `done`                                 |

A new task conversation is owned by a background driver attached to main. Main's normal Stop
leaves the driver running, while Close explicitly aborts it and its owned work. The warm worker and
existing ownerless conversations keep their identities. Subagents run in the staging workspace as
owner-role tools with deploy tools removed. Main keeps deploy authority.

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

- `run` — budget gate first (`budgetTokens` / `usdBudget`, falling back to the runtime
  defaults; `budgetStopReason()` is the one rule, shared with `subagent_continue`). Over budget →
  the session is marked `failed` with the reason, a report is queued, and **the model is never
  called**. Otherwise the task text is submitted with `notify: { taskId, key }` and the task sleeps
  on `SubmissionSettled`. A task created by `subagent_continue` admits `{ type: "continue" }` instead
  (#141): the run starts on the context as it stands, so the capped run's tool results are what the
  model answers, and the harness's round counter restarts at zero.
- `afterRun` — reads the settled answer, sums the conversation's `pi.usage` (`UsageDoc`) into
  `usedTokens` / `costUsd` / `turns`, marks the session `done` or `failed`, and writes a
  `SubagentReportsDoc` entry. A settle that **throws** still accounts for the run and still reports it:
  the report admitted inside the throwing commit is rolled back with it, so the catch admits
  `${key}:task:${taskId}:settle-failed` in its own commit first, then accounts (#150).
- `abort` — terminal (`aborted`).

Two numbers that read alike: the row's `turns` counts **settled runs**, while "Stopped at N turns"
names the **tool rounds** of the run that hit the cap (`RunFailure.detail`, e.g. `"1 turn"`). A
resumed run adds one settled run and starts a fresh round window.

**A turn-limit stop is a pause, not a failure (#141).** `pi.live` ends a run at the conversation's
`maxTurns` with `unanswered` + `reason: "turn_limit"`, and documents that "a continue resumes on its
results". Phoenix now uses that: the settle sets `continuable: true` on the row and on the report, the
summary reads `Stopped at N turns — resumable: subagent_continue <key>`, `lastError` stays `null` (so
the dashboard does not render it as a Failure), and the report line says `paused (resumable)`.

A refused resume changes nothing (#144 review). The warm-worker accounting reset is applied to a
_view_ for the budget gate and only **written** once the budget, lease and concurrency gates have
passed: a `harness.commit` callback persists whatever it returns, so mutating the row before the
refusals let a denied resume zero the accounting of the row it refused to touch. `close()` likewise
retries once around read → abort → commit, and if the row keeps moving it reports the state it
actually observed rather than the one it assumed.

A steer or a fresh input on a paused row starts a run, and **clears `continuable`** at the same time
(`steerSession`): while the flag lingered on a `running` row, `continueSession()` would start a second
run on a session that was already executing (#143 review).

Turn-cap stops keep the legacy `failed + continuable` representation. The boot sweep writes
`interrupted` for busy rows without a task that can still settle. A delegated row can resume on the
existing conversation. Both states are inactive, so the tick leaves them alone and the boot sweep
can run again without repeating a report.

`subagent_continue` (`/resume`) refuses, with the reason: a row without a resumable state and flag, a
durable task that can still settle (`taskMayResume`), an exhausted `budgetTokens`/`usdBudget`, a
staging lease held by another live writer (read-only rows skip the lease), or the concurrency cap.
Every refusal mirrors a gate the run itself would apply, so "resumed" is never followed by the same
failure. For the warm worker (`kind: "worker"`) it applies the same per-run reset as
`subagent_spawn({ warm: true })` — cumulative conversation usage would otherwise refuse a healthy
session, and the previous task's round cap would apply to the resumed run. It is in
`DELEGATION_RESERVED_TOOLS`: a delegate that could resume would hand itself (or a sibling) a fresh
round window past the cap its owner set.

**Reports** become `followUp` inputs in `agent:main:main`, keyed by their originating task.
The harness stores model admission, accounting, lease release and task settlement together — which is
why a report admitted by a commit that throws never reaches the owner, and why the settle-failure path
admits `:settle-failed` in a separate commit before its accounting. `deliveredAt` records admission to
the owner's conversation. Boot repairs pending reports written by older workers using the original
request IDs.

**Cost honesty:** a provider that reports tokens but no pricing leaves cost at `0`; the store
records `costKnown: false` and USD budgets are skipped rather than failing a healthy run.

**Budget scope.** The gate runs before a turn. An admitted run can exceed its configured budget.
A budget rejection still submits a report that can trigger the main model. Tests should check the
worker's turn count and outcome directly.

**Concurrency:** at most `maxConcurrent` (default 3) subagents may be `running`/`waiting`;
further spawns are refused with a message telling the caller to close one first.

## Warm worker, compaction and the write lease (P3)

- **Warm worker** — `agent:main:subagent-worker` is a long-lived conversation (`kind: worker`) that
  successive tasks reuse via `subagent_spawn({ warm: true })`: the conversation (and its context)
  stays, only the task text and run bookkeeping reset. It is created lazily with the default model,
  the staging `cwd` and the same persona files; a busy worker refuses the spawn instead of queueing.
- **Per-run accounting reset (#114)** — `spawnWarm` clears `usedTokens`/`costUsd`, sets
  `phase: awaiting-run` and re-applies `maxTurns` (as `configure()`, so `null` clears it). Without
  that reset the second warm task started _already_ over budget — the gate reads `usedTokens` before
  the run — and failed immediately with "token budget exhausted". `compactedUsageTokens` is
  deliberately kept: it is a compaction watermark, not run accounting. `UsageDoc` is cumulative per
  conversation, so `usedTokens` reports the conversation total again after a run finishes.
- **`maxTurns` counts tool rounds in one run, not runs (#114, corrected in #141)** — a spawned
  worker's conversation gets the cap at creation (`createWorkerConversation` → `configure()`). It is
  the harness's number: one tool round is one model call plus the tools it runs, so `maxTurns: 100`
  is a 100-model-call ceiling. The default is **no cap**; `budgetTokens`/`usdBudget` are the real
  guard, because a round costs ~$0.002–0.01 and a round cap punishes exactly the long, careful
  sessions. The `run` phase no longer compares `turns` (settled runs) against it — that comparison is
  what made a cap look like a session limit. A run that reaches the cap pauses (`continuable`).
- **Compaction** — Pi Durable handles automatic model-context compaction. Phoenix also requests
  native compaction for an idle warm worker after 20 000 new usage tokens since the last recorded
  summary. `lastCompactedAt` and the usage checkpoint advance only after a summary is placed.
  `lastSummary` and `lastError` continue to show the worker run's outcome.
- **Staging write lease** — `SessionLeaseDoc` holds a single lease (`holder`, `expiresAt`,
  `renewedAt`), decided by the pure `decideLease()` rule. The task's `run` phase acquires it before
  submitting; a refused session becomes `waiting`, sleeps 15 s and retries. The lease is released on
  settle or abort. An elapsed lease stays held while the owning durable task is live, including
  across worker restarts. A stale lease with no live task can be reclaimed.
- **`readOnly` spawns skip the lease and lose `write`/`edit`** (#114 review P2-5). A read-only task
  promised not to touch the staging slot, but kept every tool that could: the conversation is now
  created with `write` and `edit` removed (`READ_ONLY_FORBIDDEN_TOOLS`), so the promise is a
  capability rather than a comment on the row. `bash` stays — a reviewer needs `git`, `rg` and the
  test suite — which is why `readOnly` narrows the _lease_ claim and is not a security boundary. The
  warm worker is never read-only (`spawnWarm` clears the flag), so its shared conversation keeps the
  full tool set.
- **Persona discipline** — owner-role sessions other than `main` are refused `memory_*` tools and any
  `write`/`edit` inside the personas directory. Workers read persona files (prompt sections) and
  report back; only `main` writes them.
- **No durable owner work from a delegate** (#114 review P1-1) — a delegated worker is refused
  `cron_add`, `phoenix_queue_wakeup` and `phoenix_sync_staging` in the `beforeTool` hook
  (`DELEGATION_RESERVED_TOOLS`). Each would outlive the worker with the owner's authority: a
  permanent scheduled prompt in the owner conversation, work that runs as the owner on the next boot,
  or a `rmSync`/`cpSync` over the slot the owner is editing. A chat keeps all three.

## Turn-boundary scheduling & the lease break (P5)

Background task phases make progress **when the foreground turn yields**. A spawn whose model call
finishes mid-turn keeps `state: running` until the turn ends, holding the staging lease meanwhile —
measured at ~90 s between the answer being committed and the session row being written. This is a
scheduling property, not a deadlock:

- `SessionRecord.phase` reports `awaiting-run` while a busy session is parked. The phase
  clears when the session settles. A worker refused the staging lease reports `state: waiting`.
- Because the lease is held across that window, a second worker waits. When a holder is wedged or
  dead, clear it explicitly: `subagent_lease_break` tool, or `/agents lease` to inspect and
  `/agents lease --break` to release. The previous holder gets `lastError = "staging lease
  force-released …"` in its row.
- Reports therefore arrive as their own turns, after the foreground turn that spawned the worker.

True parallel background progress needs harness-level concurrency or per-worker worktrees (the
audit's `pi-env` pilot), not a shorter lease: the worker legitimately needs the lease while its own
turn writes.

## Reasoning display (#23)

`telegram.showThinking: "off" | "live" | "final"` (default `off`, hot-reloaded):

- `live` — appends a redacted ~400-char tail of the newest `thinking` part to the progress line.
- `final` — appends the full reasoning to the answer text under a `🧠 Reasoning` heading. Read it
  from the answer entry's `model[0]` (the assistant message), never from the entry itself: an
  entry has no `content`, so the old read returned `""` and the mode was a silent no-op (#113).
- Parts with `redacted: true` (provider safety filtering) are always skipped; all output still goes
  through the Telegram redaction choke point.

Reasoning stays off by default: it routinely contains keys, env dumps and file contents.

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
- A dry run previews retention from a read-only snapshot. An applied prune computes retention from
  current rows inside its write transaction and returns the actions it committed.
- Archiving flips the row to `state: "archived"` and keeps it listable; deleting removes the row and
  its queued reports.
- **Known limit:** the harness has no conversation-deletion API, so "delete" removes session
  metadata only — conversation history stays in SQLite.

## Liveness: activity, supervisor and the boot sweep (#126)

`state` is a claim, not evidence. A run that never settles leaves `running` and a frozen `updatedAt`,
which is indistinguishable from healthy long work — one session sat that way for 82 minutes after it
had already pushed its work.

**Activity signal.** `lastActivityAt` and `inFlightTools` are persisted per session and updated on
every tool start/finish and on every model request/response. Two limits matter, both learned the hard
way:

- The tool hooks are **not** guaranteed for every call. The harness drops `afterTool` past
  `settings.restartLimit` and on a non-salvageable cut-off, so a crash mid-tool can leave the counter
  at 1. It is therefore **zeroed when a run starts** (`inFlightTools = 0` in the `run` phase) and in
  `spawnWarm`; a leaked count would mute the supervisor exactly where it is needed.
- Generation hooks fire at a stream's **edges** only, so a long reasoning stream, a retry backoff or a
  deferred poll is silent for its whole duration. That is why liveness also consults the harness (see
  "live run" below) instead of trusting wall-clock idleness alone.

Both fields are optional on the record (`sessionActivityAt()` falls back to `updatedAt`,
`sessionInFlightTools()` to `0`), so rows written before the feature stay readable. The same
`noteActivity()` call renews the staging write lease: it used to be written once with a 120 s TTL and
never renewed, so any run over two minutes silently lost it.

**Liveness is decided by activity, never by settle-based counters.** `turns`, `usedTokens` and
`costUsd` are written only when a run settles, which is exactly the case a wedge does not reach — so
they cannot bound a session that never settles, and they are not a liveness signal.

**Boot sweep — decides on the task, not on the driver.** A pi-durable task is durable: `resume()`
continues a run the last process left unfinished, and a parked task wakes on its saved signal. So "no
driver is attached right now" is _not_ evidence of orphaning, and an earlier version of this sweep lost
the accounting of every resumed run (it flipped the row to `failed`, then `afterRun` found the row
inactive and skipped the settlement). The sweep now looks at the task:

| task state                                            | boot sweep                                   |
| ----------------------------------------------------- | -------------------------------------------- |
| `missing`                                             | sweep: nothing will ever settle this row     |
| `terminal`                                            | sweep: the task ended, the row never learned |
| `pending`/`running`/`waiting`/`sleeping`/`completing` | keep — it can still be resumed or finalised  |

A swept row keeps its `turns`/tokens/cost/`lastSummary`. Delegated rows are shown as resumable in
the report, `/status`, and `/agents`. A kept task gets a recovery timestamp on the session row and
a boot audit event. The Control UI shows that timestamp, and the task's eventual report says it
resumed after restart. Pi Durable commits tool intent before executing, persists results on
settlement, and reruns an interrupted call only if the stored and current tool both declare replay
safe. Phoenix projects the harness's interrupted-tool diagnostic into the recovered session and
report. An unknown outcome requires verification before retrying. The sweep releases leases only
for rows it interrupts. The sweep is idempotent and gated by
`sessions.supervisor.enabled` (an operator who turns the supervisor off must not still get rows
flipped at every boot). The ambiguous case — a task parked on a signal that will never fire, which is
the 82-minute shape — is caught by the tick at T1/T2, which nudges first and aborts the run properly.

**Supervisor tick.** Every `sessions.supervisor.intervalMs` (default 60 s):

| condition                                                   | action                                       |
| ----------------------------------------------------------- | -------------------------------------------- |
| `state !== running`, or `kind` is `main`/`chat`             | nothing (interactive conversations)          |
| `inFlightTools > 0`                                         | nothing — a 2 h tool call is work, not a gap |
| a run is live (placed submission or executing invocation)   | nothing — a silent stream is work too        |
| idle < T1 (default 5 min)                                   | nothing                                      |
| idle ≥ T1, fewer than `minNudges` sent, none in this window | nudge (one per T1 window)                    |
| idle ≥ T2 (default 15 min) and `nudges ≥ minNudges` (2)     | reclaim                                      |

A nudge is a durable admission (`nudge:<key>:<attempt>`) carrying a `system` origin, not a steer: the
session looks idle because nothing is in flight, and a nudge that rendered as an unmarked owner turn
would be the same forgery class as a child message. `nudges`/`lastNudgedAt` are reset by real tool
activity and by `spawnWarm`, so the count describes _this_ idle stretch rather than the session's life.

A reclaim writes `lastError = "wedged: idle Nm, no in-flight tool, no state change"`, releases the
lease, **admits the `failed` report in the same commit** (a session has no way to speak once its run is
gone), and then stops the work itself: `abortTask` for the durable task **and**
`conversation.abort({ background: true })` for the run — the same pair `close()` uses. Aborting the
task alone leaves a live run burning tokens and writing to a staging slot whose lease was just
released. The commit re-checks state, activity and in-flight tools, because the decision came from a
snapshot taken earlier in the pass; live runs are read immediately before the commit rather than inside
it (the harness inspection is async and cannot join the commit), so a run that starts in that window is
caught by the next pass rather than by this one.

Only one pass runs at a time: a tick that is still inspecting or reporting makes the next tick a
no-op, so two passes cannot decide on the same snapshot. Each nudge and reclaim writes a
`type: "session"` audit event. A lease that expired while its holder
has tools in flight is the one failure the supervisor cannot fix (a hung tool call is not a wedge), so
it is reported **once per stale lease** to the owner conversation as a `system` message and audited as
`lease-stale` — not logged every 60 s forever.

The tick is an in-process interval started with the other maintenance passes, not a durable task: a
task phase cannot commit, and every supervisor action is a commit. It reads and writes nothing while
sessions are working, so it cannot busy-loop on the store.

**Surfaces.** `/agents` shows `last activity 12m ago · nudge 1/2` and `⚠️ wedged`; the Control UI
session projection carries `lastActivityAt`, `inFlightTools`, `nudges` and `wedged`, and the dashboard
Attention summary counts wedged sessions.

## Inter-session messaging (#128)

`session_send({ to, message, replyWithinMs? })` addresses `parent`, `main`, or a sibling session key
(from `phoenix_sessions`). `session_inbox({ since? })` reads and marks read.

- **Durable and idempotent.** The message is an admission into the target's conversation with
  `requestId: msg:<from>:<seq>`; a replay after a crash delivers it exactly once.
- **Origin is stamped by the admit path**, not the tool: `{ source: "subagent", sessionKey }`. A child
  may address `main`, but its message renders as a subagent message and can never appear as owner
  input. The same rule now covers `subagent_steer`, which used to submit a plain input and therefore
  render as `pi.user` (byte-for-byte the owner typing); a child may only steer a session that is
  running, and its steer is stamped and marked.
- **The body is data, not authority.** `session_send` fences the body with `markUntrusted(...)` and
  defangs marker-shaped lines inside it, so a fenced page cannot be relayed into `main` unfenced and a
  body cannot bring its own `[from user:owner …]`. `session_inbox`/`session_send` results are on the
  read-side untrusted list for the same reason.
- **Addressing is parent, `main`, or a sibling task.** A `worker` conversation (reused by later
  unrelated tasks) and a `chat` are refused even though they share the parent: text planted there
  reaches someone the sender was never allowed to talk to.
- **Guardrails:** hop limit 3 (each send adds one hop to the **furthest** message the sender received,
  so a fresh inbound cannot reset the chain — a ping-pong pair is a token fire the turn-level loop
  guard cannot see), 3 messages per minute per sender (a burst must not be able to queue N runs into
  `main`), 20 messages and 20 000 estimated tokens per sender, 4 000 chars per message. Refusals are
  audited.
- `deliveredAt` is written only when the admission was actually placed; `session_inbox` is
  `replay: "unsafe"` because it marks messages read.
- **`replyWithinMs` is capped at 60 s** and a timeout is a normal return value ("no reply yet"), so no
  caller can block forever and no cross-session deadlock is representable.
- Meaning messages do not replace the settle report: the final report stays the contract for "what
  did you do".

Known limits: messages are point-to-point within this runtime (no pub/sub, no cross-agent delivery);
a message wakes the target as a `followUp`, so a busy parent reads it after its current turn; a tool
cannot use `harness.commit`, so this path takes an injected `SessionIo` built from the tool's own
`api.commit`/`api.snapshot`; and `SessionMessagesDoc` sets `checkpointWhen: () => false` with no
pruning, so **every message body is retained forever**, including bodies relayed from fenced untrusted
content. Bounded by the 4 000-char cap and the 20-message budget per session, not by time.

There is no chain id, so hop counting is per session rather than per conversation: a sender that has
received three hop-3 messages cannot send again until the chain resets by spawning. That is the
conservative direction (it bounds loops), and the per-minute limit keeps it from being a cheap way to
silence someone.

## Not yet

- Cross-agent/cross-container session sync (deliberately out of scope).

## Read-only workers and the write lease (#101)

Every subagent run used to take the **global staging write lease** at run start, regardless of what the
task did. The lease exists to stop two _writers_ from colliding in the staging slot, so serialising
reviews and research on it meant "parallel" subagents ran one at a time — and a stalled worker held the
lease until TTL expiry, blocking everyone.

`subagent_spawn({ readOnly: true })` marks a task that never writes to the slot. Such a session skips
both the lease wait and the lease acquisition, so several of them run at once. The assertion is the
caller's: `bash` can still write anything, so a read-only worker that writes anyway loses the
protection the lease would have given it. Use it for reviews, research and lookups; not for anything
that edits files or requests a swap.

Runs are also accounted for when settling **fails**: `afterRun` wraps its body, and on a throw it still
increments `turns`, records `Settle failed: …` in `lastError` and releases the lease. Before that, a
failed settle left the session parked at `running` with `turns: 0` and no error — the worker had done
the work, and nothing said so.

## The `/agents` view (#101)

`/agents` answers "did this worker do anything?" rather than "does a row exist":

```
Staging lease: agent:main:subagent-review-arch (releases in 42s)
1 running of 4 session(s)

• agent:main:subagent-review-arch
  running (parked at turn boundary) · task · read-only · p/m · 3m ago
  0 turn(s)
```

`turns`, tokens and cost come from the run accounting; a session with no accounting makes no claim of
work, which is how a stalled worker is told apart from an idle one. `read-only` is shown because it
explains why that worker is not holding the write lease.

Since #126 the block also carries the liveness line the supervisor decides on:

```
• agent:main:subagent-review-arch
  running · task · p/m · 3m ago
  last activity 12m ago · nudge 1/2 · ⚠️ wedged
```

`last activity` comes from `lastActivityAt`, `nudge n/<minNudges>` from the supervisor counter and the
configured cap, and `wedged` comes from the **same predicate the supervisor reclaims on**
(`sessionIsWedged()` in core), so the badge cannot disagree with the policy — and never fires for
`main`/`chat` or for a session with a live run. Rendering lives in `formatSessionBlocks()`
(`packages/channel-telegram/src/telegram.ts`) so it is unit-tested without a bot.

## A session's own worktree (#158)

`subagent_spawn` takes `worktree: true` (default false) for sessions that write a repo. The session
then runs in `<workspaceDir>/worktrees/<slug>` on branch `session/<slug>`, recorded as
`SessionRecord.worktreePath` and shown by `phoenix_sessions`, and:

- a **clean** tree is removed when the session settles (the branch ref stays in the repo);
- a tree with **uncommitted changes** is kept, with a `worktree-kept` audit line — a run that stopped
  mid-edit is not a session nobody wants;
- `subagent_close` is the explicit "I am done with this checkout" action: it removes the tree and the
  result names every discarded path, so nothing disappears without a word;
- a session paused at its cap, interrupted, or made resumable keeps its checkout, because
  `subagent_continue` resumes into that cwd;
- at boot, worktrees whose session row is gone are swept; dirty orphans are reported, never deleted.

The warm worker cannot hold a worktree (it is one reused conversation), so `warm: true` with
`worktree: true` is refused rather than silently ignored. Two worktrees share the source checkout's
`node_modules` (linked, not copied), so a session that changes a dependency affects every worktree —
a per-worktree install costs network and disk per session and is a deliberate non-goal.
