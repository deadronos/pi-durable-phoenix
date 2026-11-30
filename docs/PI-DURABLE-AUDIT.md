# Pi Durable integration audit

**2026-11-30 · Phoenix `3c1ed86` · Pi Durable `1.7.0`**

This audit records the checkout before the changes for
[#48](https://github.com/deadronos/pi-durable-phoenix/issues/48). For the implemented workflows and
pilot setup, see the [architecture guide](agents/architecture.md) and
[deployment guide](agents/deploy-and-runtime.md).

Phoenix already delegates the agent loop, conversation history, model retries, tool execution,
compaction, and crash recovery to Pi Durable. It uses much of the core API. The clearest
reimplementation is the MCP client. The largest architectural gap is that several Phoenix workflows
store their intent in one place and finish through an in-memory callback, a timer, or a direct send.
Pi Durable already offers the task, ownership, signal, and transaction primitives to close those gaps.

**Recommendation.** Keep Node, TypeScript, SQLite, and one active harness. Move agent-facing
handoffs into durable tasks, replace the MCP protocol layer with `pi-mcp`, and make extension
promotion the normal path for self-edits. For the larger redesign, put editable workspaces and shell
execution in a separate `pi-env` container. Keep a small, independent supervisor and host deploy
approval for changes to the harness itself.

## Scope and evidence

This is a source audit. The [lockfile](../pnpm-lock.yaml#L23) and installed package both resolve Pi
Durable, Pi AI, Pi Schema, Chord, and Code Mode to `1.7.0`. The npm `latest` tag for Pi Durable also
reported `1.7.0` during the audit. Recommendations below use the tagged API and distinguish proposed
changes from checked-in behavior. Pi Pocket's interactive guide was written against `1.0.2`. Its
second part and engineering notes are application examples. A package swap, crash-injection run,
or new container topology would need its own validation. [Earendil announcement][announcement] ·
[Pi Durable 1.7.0 README][durable] · [Pi Durable 1.7.0 specification][spec] ·
[Pi Pocket guide][pocket] · [Pi Pocket architecture][pocket-arch] · [Pi Pocket engineering][pocket-eng]

## What Phoenix already delegates

| Area                                  | Phoenix today                                                                                                                                                                       | Audit                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent loop and storage                | `Harness.open()` over upstream Node SQLite, `resume()` at boot, one root plus multiple conversations, Pi AI built-in providers                                                      | Core durability is upstream. Phoenix supplies configuration, paths, and process supervision. [Runtime](../packages/agent/src/runtime.ts#L396) · [Persist and resume][resume]                                                                                                                                                       |
| Input, retries, and operator controls | `submit()` with request IDs, steer/follow-up modes, settlement waits, `abort()`, `reset()`, `compact()`, and configured retries and compaction                                      | Keep these APIs. Telegram identity, authorization, formatting, and delivery receipts are product responsibilities. [Prompt](../packages/agent/src/runtime.ts#L679) · [Controls](../packages/agent/src/runtime.ts#L918) · [Busy conversations][busy]                                                                                |
| Tools and extensions                  | `CodingTools`, per-conversation `NodeExecutionEnv`, prompt sections, `beforeTool` hooks, Tool Search, optional QuickJS Code Mode, and live registry installs                        | The registry and tool tasks are upstream. Phoenix owns tool policy, file discovery, and promotion. Code Mode's JS sandbox and the shell environment are distinct execution boundaries. [Registry](../packages/agent/src/tools/index.ts#L1) · [Runtime setup](../packages/agent/src/runtime.ts#L380) · [Tools and Code Mode][tools] |
| Application workflows                 | `phoenix.cron` and `phoenix.subagent` use `defineTask`, durable sleeps, task checkpoints, documents, and `SubmissionSettled`. Approvals use durable signals and memoized deadlines. | These are real uses of Pi Durable. Cron expressions, quiet hours, quotas, worker reuse, and approval rules remain Phoenix policy. [Cron](../packages/agent/src/cron.ts#L228) · [Subagents](../packages/agent/src/sessions.ts#L130) · [Approvals](../packages/agent/src/approvals.ts#L196) · [Sleeping and waking][sleep]           |
| Progress and usage                    | `observeConversation()` projects `pi.live` into Telegram updates. The worker samples native usage and task counts for the watchdog dashboard.                                       | `watchTaskGraph()` and `pi.inbox` could expose blocked definitions, queues, and approval waits for diagnosis. Live partials can reach observers before their deferred disk flush. [Progress and usage](../packages/agent/src/runtime.ts#L601) · [Watching conversations][watch] · [Task graph][graph]                              |

Two SQLite uses are independent of the harness. `telegram.sqlite` persists accepted bot updates and
outgoing chunk receipts across a worker restart. The FTS5 index and persona files serve long-term
recall and operator-editable memory. Pi Durable documents are useful for metadata that must commit
with an agent action. Full-text indexing, backup policy, and Telegram delivery require their own
implementations.
[Delivery queue](../packages/channel-telegram/src/delivery.ts#L20) ·
[Memory manager](../packages/core/src/memory.ts#L75) · [Durable documents][state]

Beyond Pi MCP and Pi Env, two companion capabilities could become useful. Phoenix already uses
Chord contexts and state observers indirectly through the harness. Chord's app links and replicated
views are an option if a second interactive client needs live transcript and task state. Pi Telemetry
is a transitive dependency, and Phoenix could supply an adapter for phase latency, resumed tasks,
and failures if operator diagnostics outgrow the current dashboard. The Pi coding-agent CLI is a
separate image tool, while Pi Durable runs Phoenix's conversations. [Chord integration examples][chord] ·
[Pi Telemetry][telemetry] · [Image tools](../deploy/npm-packages.txt#L1)

## Where to simplify or fix the integration

### 1. Replace the MCP protocol implementation

`StdioMcpClient` implements subprocess framing, JSON-RPC request correlation and timeouts, the
handshake, listing, calling, and shutdown. Its adapter also normalizes tool names and content.
`@earendil-works/pi-mcp` `1.7.0` already ships `McpClient`, `StdioTransport`, cancellation, listing
and invocation, schema and naming helpers, and model-content mapping. Retain a small Phoenix adapter
for config, allowed servers, deferred registration, logging, and registry lifecycle. Preserve
existing `mcp__…` names and extension IDs where possible because tool policy and conversation
configuration refer to them. Test stdio startup, tool results, failure, cancellation, and reload
against a fixture before removing the old client. HTTP and OAuth can wait until there is demand.
[Phoenix MCP client](../packages/agent/src/mcp.ts#L40) · [Pi MCP 1.7.0][mcp]

### 2. Make subagent ownership and report delivery durable end to end

Phoenix creates ownerless worker conversations and starts a background task on each. It writes
`SubagentReportsDoc`, settles the task, then calls the parent through `void deps.onReport`. There is
no report drain or receipt update in the audited source. A crash or failed parent submission can
leave a saved report that never reaches the parent. Close uses ordinary conversation abort, which
skips the background driver. The shared staging lease defaults to 120 seconds and the driver
acquires it before submitting, with no renewal during the wait. Longer work can outlive that lease.
The outcome and turn counters also commit before the terminal state, so a restart in between can
count the same completion again. The architecture guide's single-writer guarantee is therefore
stronger than the current lease enforces. [Architecture guide](agents/architecture.md#sessions--subagents) ·
[Task settlement](../packages/agent/src/sessions.ts#L286) ·
[Lease](../packages/agent/src/sessions.ts#L547) · [Close](../packages/agent/src/sessions.ts#L738) ·
[Report sink](../packages/agent/src/runtime.ts#L557) · [Ownership and abort][ownership]

Use the upstream split between a task-owned conversation for synchronous delegation and a background
anchor plus a reporter task for asynchronous delegation. Phoenix's current immediate-return spawn
fits the background pattern. Create the conversation, task, and any required alias or receipt in one
commit where possible. Use `SubmissionSettled` for all outcomes and derive report identity from the
task or submission. Admit the parent's follow-up with `admit(tx, …)` in the same commit that records
the receipt. Commit worker settlement, accounting, and report creation together. Release the
workspace before that report needs any model work. Define explicit Stop and
Close behavior against task ownership, while preserving the operator's ability to cancel a detached
worker directly. Keep aliases, budgets, warm reuse, and retention only where they serve the operator.
Use workspace isolation for new workers or retain an enforced, renewable single-writer policy until
they each have a worktree. [Foreground example][foreground] · [Background example][background] ·
[Transactional admission][busy]

### 3. Persist approvals and post-boot handoffs before acknowledging them

- **Approvals.** `beforeTool` already uses the upstream gate pattern. The Telegram callback ID and
  lookup live in maps, and a 25 ms timer tries to send after the gate parks. Reopen can re-ask a parked
  gate, but a button sent by a previous process has a volatile lookup. Give each question a stable ID
  backed by a durable record with task ID, deadline, and the argument fingerprint the owner saw.
  Project the prompt after the task is observably parked, rebuild pending questions on boot, and
  persist delivery status. Retain owner validation, expiry, and the separate host-side deploy
  authorization. [Approval manager](../packages/agent/src/approvals.ts#L91) · [Tool gates][gates]
- **Wake-ups and rollback diagnosis.** Boot currently unlinks the notice before the delay, Telegram
  send, or harness admission. A second stop can lose the work. For a requested wake-up, persist a
  one-shot task that waits for the intended boot or deploy receipt, then sleeps until an absolute
  deadline. Import external watchdog and broker notices by stable event ID, committing a durable
  receipt before acknowledging the file. Reuse the Telegram outbox for operator notices and replies.
  The watchdog remains available independently to report a failed boot. The architecture guide's
  durability description covers the file surviving a restart. It also needs to account for the
  gap after the file is unlinked. [Architecture guide](agents/architecture.md#post-boot-wake-ups) ·
  [Post-boot handler](../packages/agent/src/runtime.ts#L947) ·
  [Direct boot notification](../packages/agent/src/index.ts#L92) · [Durable delays][sleep]
- **Telegram delivery.** Preserve the existing queue boundary while these workflows move. Pi's
  `requestId` deduplicates admission to a conversation. Telegram sends have their own acceptance and
  receipt boundary, so an accepted chunk can be repeated after a crash before its receipt is saved.
  A local ingress record can eventually commit atomically with `admit(tx, …)` if it lives in the same
  harness transaction. For completion handlers keyed to each input, prefer `SubmissionSettled`.
  The `afterRun` hook with `hookTask()` can schedule work after a successful answer, while the run
  remains busy, and skips failures and aborts. Use it for bounded post-answer work that needs those
  semantics, such as a validation task. [Telegram intake and receipts](../packages/channel-telegram/src/telegram.ts#L720) ·
  [Run-end hooks][run-end] · [Submission admission][busy]

### 4. Use upstream recovery and observation at the host boundary

The worker logs `onReport`, while readiness is a timer that writes the worker heartbeat. A fatal
storage error ends the harness and requires a reopen. On `onReport` with `kind: "storage_failed"`,
schedule the existing shutdown path outside the report callback, stop readiness, and let the
watchdog replace the worker. Earendil's Cloudflare demo uses an earlier API for the same reset policy.
Surface blocked tasks and failed migrations in `/status` or in worker diagnostics. Choose an explicit
`afterFailedRun` policy for queued Telegram inputs. Upstream's default waits for fresh input, which
can leave already-saved follow-ups pending after a failed run. [Runtime report and heartbeat](../packages/agent/src/runtime.ts#L496) ·
[Recovery semantics][failures] · [Official host example][cloudflare]

Use the upstream per-conversation compaction settings for ordinary context management. Keep an
extra worker-only compaction policy only if it serves a measured goal before the model's automatic
threshold. Today's worker trigger reads cumulative `UsageDoc` totals and records `lastCompactedAt`
when it requests compaction. If the policy stays, base the trigger on current context or a tracked
delta and record completion from the compaction task outcome. The memory extension already uses a
compaction hook for application context. Session pruning removes Phoenix metadata, and the audited
API retains transcripts. Actual transcript disposal is a separate lifecycle requirement.
[Worker compaction and pruning](../packages/agent/src/sessions.ts#L684) ·
[Memory hook](../packages/core/src/memory.ts#L350) ·
[Phoenix session conventions](agents/sessions.md#retention-p4) · [Upstream compaction][compact]

## Architecture choices

| Option                                                              | What changes                                                                                                                                                                                                                                                                                                             | Trade-off                                                                                                                                                                                                                       |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Harden the existing container                                       | Keep Blue/Green slots and the broker. Adopt `pi-mcp`, durable handoffs and reporters, and harness-aware health. Merge the shared mechanics of the plugin and hot-zone loaders.                                                                                                                                           | Smallest migration and fastest reliability gains. The worker, code-edit shell, and editable live extension path still share the container's privilege boundary.                                                                 |
| **Recommended target: stable worker, separate execution container** | Keep the current Node/SQLite worker and Telegram initially. Route built-in shell and file tools through `pi-env` `RemoteExecutionEnv` to a separate execution service. Give each delegated worktree its own workspace when concurrency matters. Promote ordinary self-edits as reviewed/versioned Pi Durable extensions. | Stronger separation and fewer full swaps for routine changes. Requires a network and workspace lifecycle, and a deliberate adapter for custom tools that directly use Node filesystem/process APIs.                             |
| Hosted or hibernating harness                                       | Use one SQLite-backed Cloudflare Durable Object per harness, host alarms for wake-ups, a Telegram webhook, and remote execution. Earendil documents this pattern for an intermittently active chat service.                                                                                                              | Changes the hosting and ingress model and still needs an execution service for shell or Git work. For a self-hosted, always-on agent with local source and host deployments, the simpler Node layout is the better current fit. |

The proposed two-service layout keeps the existing host deployment controls. Tool execution and
deployment authority are separate concerns. [Current Compose layout](../docker-compose.yml#L1) ·
[Pi Durable execution environments][env-api] · [Pi Env 1.7.0][env] ·
[Official Cloudflare example][cloudflare]

Earendil's `p3` prototype illustrates a similar division between supervised processes and plugins
that can roll out while the server is running. It uses its own Chord-based host and per-session
workers. Phoenix can borrow that division while keeping its current Telegram host and shared harness.
[Pi p3 prototype][p3]

```text
Telegram ──▶ Phoenix worker ──▶ model providers
             one writable Harness + persistent SQLite
             approvals, channel receipts, trusted extensions
                       │
                       │ Pi Env execution interface
                       ▼
             Execution container
             shell, Git, worktrees, candidate extensions

Supervisor / host broker ──▶ health, trusted promotion, worker rollback
```

Keep provider and Telegram credentials and the harness volume on the worker side. Keep the deploy
broker on the host. Mount only intended workspace paths into the execution service and use a
least-privilege execution user. Custom tools and extension modules installed in the worker still run
as worker code, so remote execution alone does not isolate a live import. Make the installer a
trusted promotion step, validate candidates away from production state, and keep the last-good
artifact across a restart. Stage full worker or dependency changes as immutable versions. Where the
Blue/Green path is retained, run only one writer at a time and verify that the previous version can
read any durable task, document, or storage changes the candidate commits. Code rollback does not
rewind SQLite. Keep a consistent backup and restore plan for the harness and Telegram receipt
store. Pi Durable's Node SQLite default uses WAL with `synchronous = NORMAL`, which is designed for
process-crash recovery and can lose recent commits on host or power failure. [Live import](../packages/agent/src/hotzone.ts#L111) ·
[Docker privilege setup](../Dockerfile#L55) · [Host deploy controls](agents/deploy-and-runtime.md#host-deploy-broker-deployhost-deploy-brokerts) ·
[Extension reload][reload] · [Upstream storage][storage]

## What to take from Pi Pocket

Pi Pocket is an example of a compact host around the same harness. It uses stable IDs for scheduled
messages and reporter tasks, keeps state needed after restart in harness documents, and repairs
projections that could have missed a commit. Its launcher still owns process restart. Phoenix
already follows the same direction with durable cron, registry swaps, and native `pi.live`
observation. Adopt Pocket's commit and recovery patterns where a handoff currently depends on RAM.
Its mobile web app, SSE transport, collaboration, and forks can wait for corresponding Phoenix
product requirements. [Pi Pocket architecture][pocket-arch] · [Pi Pocket engineering][pocket-eng] ·
[Pocket schedule admission][pocket-schedule] · [Pocket courier][pocket-courier]

## Suggested order of work

1. Replace `StdioMcpClient` behind the existing config and tool naming surface. Add harness-failure
   shutdown and explicit handling for queued inputs after a failed run.
2. Move report admission, approval lookup, and boot events onto durable state. Verify stops after
   intent, admission, and external send. Restart with the same databases and check that pending work
   recovers, model submissions stay deduplicated, and confirmed Telegram chunks are skipped.
3. Migrate new asynchronous subagents to explicit ownership and the durable reporter pattern. Verify
   that Stop preserves opted-in background jobs, Close stops the selected job, and simultaneous
   workers cannot modify the same workspace inadvertently. Keep existing task definitions installed
   until old tasks finish or migrate their persisted checkpoints.
4. Pilot `pi-env` with one worker worktree and validate file edits, shell cancellation, restart, and
   artifact promotion end to end. Shrink the editable-slot path after the pilot proves ordinary
   changes can be promoted as extensions. Verify rejection of a broken candidate and rollback against
   a copy of the real durable state before trusting the new deployment path.

[announcement]: https://earendil.com/posts/pi-durable/
[durable]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md
[spec]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/docs/spec.md
[resume]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#persist-and-resume
[busy]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#busy-conversations
[tools]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#tools
[sleep]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#sleeping-and-waking-up
[watch]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#watching-a-conversation
[graph]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#task-graph
[state]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#your-own-state
[mcp]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/mcp/README.md
[chord]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#examples
[telemetry]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/telemetry/README.md
[ownership]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#abort-and-subagents
[foreground]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/test/examples/21-subagent-foreground.ts
[background]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/test/examples/22-subagent-background.ts
[gates]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#gates-before-a-tool-runs
[run-end]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#work-at-the-end-of-a-run
[failures]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#failures-and-recovery
[compact]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#compaction
[env-api]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#environment
[env]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/env/README.md
[p3]: https://github.com/earendil-works/pi/blob/v1.7.0/apps/p3/README.md#plugins
[cloudflare]: https://earendil.com/posts/pi-durable-on-cloudflare/
[reload]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#reload
[storage]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#storage
[pocket]: https://tannermidd.github.io/pi-pocket/durable.html#top
[pocket-arch]: https://tannermidd.github.io/pi-pocket/architecture.html
[pocket-eng]: https://tannermidd.github.io/pi-pocket/engineering.html
[pocket-schedule]: https://github.com/TannerMidd/pi-pocket/blob/d394242da25dc920556d011787f9fcb6ce47a123/src/server/schedules.ts#L329-L383
[pocket-courier]: https://github.com/TannerMidd/pi-pocket/blob/d394242da25dc920556d011787f9fcb6ce47a123/src/server/extensions/subagents.ts#L567-L593
