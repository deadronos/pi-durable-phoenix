# Aligning Changes With Pi Durable

Read this **before** adding a mechanism. Most of what Phoenix needs already exists upstream, and a
parallel implementation is usually the most expensive possible answer.

The audit in [PI-DURABLE-AUDIT.md](../PI-DURABLE-AUDIT.md) records the full comparison; this page is
the working rule set.

## 1. Ask what Pi Durable already provides

Before writing state, a queue, a retry, or a scheduler, check this table. Links point at the API
surface Phoenix already uses.

| Need                                      | Use this, not a homemade version                                                       |
| ----------------------------------------- | -------------------------------------------------------------------------------------- |
| Persisted app metadata                    | `defineDoc` (session scope) — commits with the conversation transaction                |
| Skill usage and staged-draft metadata     | `defineDoc` (`SkillsDoc`) — skill files stay outside the transcript in the workspace   |
| Work that must survive restarts           | `defineTask` + `tx.createTask` + a registered extension (`defineExtension({ tasks })`) |
| Wait for something external               | `runtime.sleepUntil`, durable signals (`defineSignal`, `SubmissionSettled`)            |
| Wait for a specific turn/answer           | `conversation.admit(tx, …)` with `notify: { taskId, key }`, then sleep on the signal   |
| Approval gates / operator pauses          | `beforeTool` + a durable signal with a memoized deadline (see `approvals.ts`)          |
| Two processes/agents coordinating         | task ownership (`ownership: { kind: "task"                                             | "conversation" }`) instead of ad-hoc flags |
| Background work                           | tasks with `background: true`; they resume after a restart                             |
| Conversation lifecycle hooks              | `afterRun` / `afterFailedRun` / `onYield` / `GenerationHooks`                          |
| Observing live progress                   | `observeConversation` → `pi.live` (partials, tool output, compaction)                  |
| Task/queue diagnosis                      | `harness.inspect()`, `observeTaskGraph()`                                              |
| Per-conversation model/tools/cwd/maxTurns | `Conversation.configure(AgentChange)`                                                  |
| Context management                        | `Conversation.compact()` and per-conversation `compaction` settings                    |
| Tool registry changes                     | `registry.install` (replaces by name) — hot zone and plugins rely on it                |
| Transcript/config reads inside a commit   | `tx.doc`, `tx.entry`, `Tx` — never `harness.*` from inside a task phase                |

## 2. Ask what Pi Durable deliberately does _not_ do

These are Phoenix responsibilities. Implement them, but keep them thin and at the edge:

- **Transport and product policy** — Telegram identity, authorization, formatting, receipts.
- **Operator approvals for the host boundary** — the deploy broker's own authorization.
- **Model/provider choice, budgets, routing** — Pi Durable runs it; Phoenix decides it.
- **Deleting transcripts** — there is no conversation-deletion API; retention drops metadata only.
- **Cross-process scheduling guarantees** — background phases progress when the foreground yields
  (see `sessions.md`); do not design around "it will run in a second".
- **Product-specific compaction policy** — prefer the per-conversation settings unless a measured
  goal justifies more.
- **A second execution boundary** — shells/workspaces that must be isolated belong in the `pi-env`
  worker container, not in-process.

## 3. Decide: extend, wrap, or invent

In order of preference:

1. **Use the intrinsic shape.** If a task, doc, signal, or hook already models it, use it even if the
   fit is 80 % — the remaining 20 % is usually configuration, not architecture.
2. **Wrap it thinly.** Phoenix adapters (e.g. the config store, the delivery outbox) may cache or
   translate, but the durability primitive stays upstream.
3. **Extend with a documented gap.** Only when the audit names the gap (e.g. Telegram delivery
   receipts, boot-notice import). Then write the invariants down here and in `conventions.md`.
4. **Invent** — last resort, and it needs a note in the PR saying which upstream shape was rejected
   and why.

## 4. Questions to answer in the PR description

- Which intrinsic shape does this use (task, doc, signal, hook, conversation config)?
- What stays Phoenix policy?
- What happens on restart between every two durable steps? Name the commit boundary.
- Where does the operator see it (telegram, `/status`, dashboard, `/agents`)?
- If it invents a mechanism: why is the upstream shape insufficient — concretely?

## 5. Where presentation and packaging belong

Formatting is Phoenix policy, but keep it at the channel edge and read only intrinsic state:

- Progress text comes from `pi.live` (`observeConversation`), never from polling the DB.
- Reasoning/answer **content** is read through the shared helpers (`textOf`/`thinkingOf` in
  `packages/core/src/content.ts`) — do not walk `content[]` by hand in a third place; the
  `redacted` flag is a safety rule, not a detail.
- Reasoning display is `telegram.showThinking` (off by default) because it is product policy;
  `model.thinkingLevel` decides whether reasoning is _generated_. Do not conflate them.
- `runtime.prompt()` is the interactive-turn boundary (cron, wake-ups and subagent reports go
  through durable tasks), so it is the one place allowed to append display-only text.
- **Channel adapters stay concrete:** keep Telegram commands, formatting, and delivery receipts in
  `@pi-phoenix/channel-telegram`. Do not invent a shared channel interface until a second adapter
  supplies concrete requirements.
- **Choose the lightest extension mechanism:** start durable agent features as boot-registered
  bundled extensions (`defineExtension` in `packages/agent/src/`); use the hot-loaded plugin loader
  (`plugins.ts` / `hotzone.ts` via `registry.install`) for runtime-reloaded operator tools; extract
  a workspace package (`packages/*`) only when a second consumer or independent lifecycle needs it
  (and update `Dockerfile`, `bootstrap.ts`, and `DEPLOY_PACKAGES` in the same PR — see
  [architecture.md](architecture.md#package-channel--plugin-boundaries-212)). Approval enforcement,
  boot recovery, and deployment orchestration always stay with the host.

## 6. Untrusted content: a fence in an `afterTool` hook

Upstream has no untrusted-content primitive — searching pi-durable for untrusted/fence/injection terms
returns nothing relevant. What it does provide is the right seam: `afterTool` may replace a result, and
the call carries the tool name and arguments. Phoenix therefore classifies and fences in one hook
(`packages/agent/src/untrusted.ts`) using policy from `packages/core/src/untrusted.ts`. Do not add a
second mechanism, and do not fence inside individual tools: a tool added later must inherit the fence by
being named in `tools.untrusted.tools`.

## 7. Message origin: project upstream provenance, do not invent a field

Upstream already stamps `EntryRecord.byTaskId` on anything durable work appends, and exposes no
`source`/`origin`/`author` field. Phoenix therefore records identity in an entry's own `data`
(kind `phoenix.channel_input`) and projects it into the model-facing text — the durable entry is the
source of truth, the `[from …]` prefix is a rendering. If a future pi-durable release adds first-class
provenance, delete our projection and read theirs; do not keep both.

## 8. Tool exposure: use upstream's flags, do not re-implement filtering

Upstream owns exposure: `deferred: true` on a registration hides a tool until `modelTools` (array or
`add`) names it, `state.tools` filters enabled tools, and `tool_search` writes matches into the
per-agent `modelTools.add`. Phoenix only compiles _policy_ into those flags (`applyToolPolicy`), and
reads the same matcher for `/status`. Do not add a second registry or a second notion of "enabled":
a tool is exposed iff the registry says so, and `/status` must stay derived from the registry rather
than from config alone.

## 9. Thinking levels: choose, detect, report

Pi AI owns the ground truth for reasoning capability:

- `model.reasoning: boolean` — whether the model reasons at all.
- `model.thinkingLevelMap` — provider/model-specific mapping; **`null` marks a level unsupported**.
- `getSupportedThinkingLevels(model)` / `clampThinkingLevel(model, level)` (`@earendil-works/pi-ai/models`)
  — the supported list and pi's clamp rule (prefer stronger, then weaker, then `off`).

Phoenix policy is only _which_ level to ask for: `model.thinkingLevel` in `phoenix.config.json`
(`off|minimal|low|medium|high|xhigh|max`). At configure time the runtime resolves the requested level
against the selected model with `resolveThinkingLevel()` (`packages/core/src/thinking.ts`), logs a
one-line warning when it had to clamp, and `/status` prints the effective level plus what the model
supports — so an unsupported choice is visible instead of silently ignored.

`thinkingLevel` **generates** reasoning; `telegram.showThinking` only **displays** it. Do not
conflate them, and do not add a second capability table — read it from the model.

## 10. Known traps (each cost a real debugging session)

- `defineDoc` needs **type aliases**, not interfaces, for record types.
- `tx.createTask` only records; the task kind must be installed in the registry.
- Request ids dedupe — anything reusing a conversation must scope them by task id.
- A commit inside a task phase can wait on the foreground turn; do not block the settle path on
  parent-session work.
- Background phases only run when the foreground yields, so "running" is not "progressing".

## Tool recovery

Pi Durable already journals tool intent and commits the result when the tool task settles. A tool
without an explicit safe replay policy is never re-executed after its intent was committed. Phoenix
records the harness interruption diagnostic on the recovered session for the operator. Mark a tool
replay-safe only when repeating its effects is safe.

## Periodic usage accounting (#129)

Pi Durable's `UsageDoc` is cumulative per conversation and retains only the latest revision.
It includes conversation responses, compactions, and nested tool usage. It has no timestamped
billing ledger. The budget extension samples these counters hourly and schedules a sample at the
configured reset. Spend before the first baseline and any interval that straddles the reset
cannot be attributed. Status labels the window partial when necessary. Hard stops use only
confirmed USD deltas within the active window.

The budget task commits the new sample, claimed thresholds, and pending notification IDs together.
It then delivers using stable IDs and removes each pending notice after delivery is accepted.
A recovery between commit and delivery retries the same ID. The audit writer checks for the ID
before appending, and Telegram deduplicates the enqueue in its existing outbox. No extra durable
commit is added to model or tool execution.

A local benchmark using 56 populated conversations in a disposable SQLite store measured the
combined global and per-session usage reads plus window and delta calculation at 0.28 ms median
and 0.40 ms p95 over 30 warmed samples on Node 26. The timing excludes the durable commit and
notification transport.

## Optional classifier (#135, #209)

Phoenix owns the caller's fallback and validates that the classifier returned one of the
requested choices. Provider calls are bounded and see redacted context. Provider adapters own
transport and response mapping only, so validation and redaction stay in the contract rather than
being re-implemented per backend. A heartbeat task first commits its choice in a task-scoped
document keyed by the scheduled tick, then applies it. Recovery reuses that decision, and the next
tick replaces it so repeated runs use bounded storage. The Pi Durable task and normal heartbeat
admission remain responsible for scheduling and execution. Revisit extracting the bundled
adapters as a workspace package when another consumer needs them or they need an independent
release lifecycle (#230).
