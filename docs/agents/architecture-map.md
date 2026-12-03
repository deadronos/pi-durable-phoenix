# Architecture map (diagrams)

Five pictures, each owned by a real file. Start here when you need the shape of the system, then
follow the file names in the captions. Prose rationale lives in
[architecture.md](architecture.md), detailed [dashboard architecture](dashboard.md), and
[deployment architecture](deployment-architecture.md); runtime and deploy operations in
[deploy-and-runtime.md](deploy-and-runtime.md).

## 1. Deployment topology

Host runs Docker Compose; the container runs **two slots** (only one is live) plus a supervisor that
outlives swaps. Four volumes hold everything that must survive a rebuild.

```mermaid
flowchart TB
  subgraph host["Host (Mac mini M4)"]
    compose["docker-compose.yml"]
    broker["Deploy broker<br/>(host-side, docker build)"]
    bindmount["./.phoenix-broker<br/>bind mount"]
    compose --- broker
  end

  subgraph container["Container: node:24-trixie (arm64) — starts as root, drops to phoenix uid 1001"]
    entry["deploy/entrypoint.sh<br/>replay runtime/data/init.sh as root, then exec su phoenix"]
    wd["packages/watchdog/src/watchdog.ts<br/>supervisor: spawns the agent, polls heartbeat (1 s), rolls back"]
    dash["dashboard :3030 (127.0.0.1)<br/>packages/watchdog/src/dashboard.ts"]

    subgraph slots["/app/runtime/slots — one live, one staging"]
      blue["blue/<br/>generation N"]
      green["green/<br/>generation N±1"]
    end

    subgraph img["/app — image code (root-owned, read-only to the agent)"]
      imgagent["packages/agent"]
      imgwd["packages/watchdog"]
    end

    data["/app/runtime/data<br/>agent.sqlite, config, deploy-state.json,<br/>heartbeat.json, wake-up.json,<br/>init.sh, deploy-history.jsonl"]
    home["/home/phoenix<br/>workspace/ (repo clone, personas, skills), .config, .local"]
  end

  entry --> wd
  wd -->|spawn + SIGTERM→SIGKILL| slots
  wd --> dash
  wd -.->|heartbeat.json| data
  broker -->|rebuild-result.json| bindmount
  bindmount --- data
  slots --- data
  slots --- home
  img -.->|seeds fresh slots at rebuild| slots
```

Owners: `Dockerfile`, `deploy/entrypoint.sh`, `docker-compose.yml`, `packages/watchdog/src/watchdog.ts`,
`packages/core/src/ipc.ts` (every path in `runtime/data` is defined here).

## 2. Deploy lifecycle: swap vs rebuild

Two different machines, deliberately. A **swap** is agent-side and never touches the image; a
**rebuild** needs the host and an owner approval in Telegram.

```mermaid
sequenceDiagram
  autonumber
  participant A as Agent (live slot)
  participant WD as Watchdog
  participant S as Slots (blue/green)
  participant B as Host broker
  participant D as Docker

  Note over A,S: Swap — agent code only
  A->>A: phoenix_sync_staging + write src into staging slot
  A->>A: phoenix_preflight (tsc, oxlint, oxfmt) — red blocks the swap
  A->>A: phoenix_queue_wakeup (work that must survive the restart)
  A->>WD: phoenix_request_swap → exit code 42
  WD->>S: stop old, promote staging, bump generation
  S-->>WD: heartbeat within 15 s?
  alt healthy
    WD->>S: record boot + swap in deploy-history.jsonl
    S->>A: handlePostBootNotices (swap notice, then wake-up)
  else crash or stale heartbeat
    WD->>S: roll back to lastKnownGoodSlot, write last-crash.log + rollback-notice.json
  end

  Note over A,D: Rebuild — image, watchdog, Dockerfile, deploy/
  A->>B: phoenix_request_rebuild (ref + resyncSlots) → rebuild-request.json
  B->>D: validate request (owner approved, host tree clean) → build → up -d
  D-->>B: container healthy
  B->>A: rebuild-result.json, next boot reports it
```

Owners: `packages/agent/src/tools/deploy.ts` (the levers), `packages/watchdog/src/watchdog.ts`
(supervision, rollback), `packages/watchdog/src/audit-backups.ts` (`deploy-history.jsonl`),
`deploy/broker/*` (host side).

## 3. The agent loop

One turn, from Telegram update to committed answer. Everything inside `Harness` is upstream
pi-durable; the hooks are ours.

```mermaid
flowchart TD
  upd["Telegram update"] --> chan["packages/channel-telegram/src/telegram.ts<br/>allowlist → role, owner-only gates"]
  chan --> rt["packages/agent/src/runtime.ts<br/>prompt(): resolve conversation, persona, model, thinking level"]
  rt --> conv["conversation.submit()<br/>(whenBusy: steer | followUp)"]
  conv --> run["Harness run<br/>packages/harness (#tool loop, retry, compaction)"]
  conv -.->|"entry data: phoenix.channel_input<br/>{source, role, sessionKey}<br/>+ text prefix [from …]"| origin["core/src/origin.ts"]
  run --> model["pi-ai model request<br/>system prompt: persona files + tool schemas"]
  model -->|tool calls| tt["ToolTask"]
  tt --> hooks{"beforeTool hooks"}
  hooks -->|persona + role gate| persona["core/src/roles.ts<br/>guest / trusted / owner, write scope"]
  hooks -->|approval gate| appr["agent/src/approvals.ts<br/>bashPatterns, tool list"]
  hooks -->|counters| usage["agent/src/runtime.ts<br/>phoenix-tool-usage"]
  hooks -->|"loop guard: nudge @3, block @6"| guard["agent/src/loop-guard.ts<br/>core/src/loop-guard.ts"]
  persona --> exec["tool.execute()"]
  appr --> exec
  usage --> exec
  exec --> ent["entries + pi.live written to agent.sqlite"]
  ent -->|live progress, throttled| prog["Telegram progress edit<br/>thinking tail when showThinking=live"]
  ent --> model
  model -->|answer| done["AssistantEntry committed"]
  done --> cap["hooks: skill draft capture (regex on verification wording)"]
  done --> reply["channel redacts → chunk → reply"]

  subgraph bg["Background tasks (durable, run when the foreground yields)"]
    sub["phoenix.subagent — one conversation per session"]
    cron["cron jobs"]
    boot["phoenix.boot_notices — boot/swap/rollback/wake-up"]
  end
  bg -.->|reports into agent:main:main as followUp| run
```

Owners: `packages/channel-telegram/src/telegram.ts`, `packages/agent/src/runtime.ts`,
`packages/agent/src/approvals.ts`, `packages/core/src/roles.ts`,
`packages/core/src/content.ts` (the single reader of assistant content).

## 4. Tool surface and exposure policy

The registry is built once at boot; role gating is per call; deferral happens at build.

```mermaid
flowchart LR
  subgraph build["buildPhoenixRegistry (boot)"]
    coding["CodingTools<br/>read, write, edit, bash"]
    life["phoenix-lifecycle<br/>status, swap, rebuild, subagents"]
    extra["cron, memory, skills,<br/>tool_search, approvals,<br/>tool-usage, codemode (optional)"]
    custom["custom builtins<br/>current_time"]
  end
  build --> policy["applyToolPolicy(tools.defer, tools.without)<br/>core/src/tool-policy.ts"]
  policy -->|"without: not installed"| gone["absent"]
  policy -->|"defer: deferred=true"| def["withheld"]
  policy -->|offered| schemas["model tool schemas<br/>(11–14 on this instance)"]

  def --> search["tool_search (BM25 over name+description)"]
  search -->|modelTools.add| schemas
  schemas --> call["model issues a call"] --> hook["beforeTool: role, approval, counters"]

  codemode["codemode tool<br/>QuickJS sandbox, durable replay"] -->|executeTool| hook
  hook --> nested["nested call (parent set)"]
```

Owners: `packages/agent/src/tools/index.ts`, `packages/core/src/tool-policy.ts`,
`packages/agent/src/skills.ts`, `packages/agent/src/mcp.ts` (MCP tools are deferred by default).

## 5. Durable state

```mermaid
flowchart TB
  subgraph sqlite["/app/runtime/data/agent.sqlite (pi-durable storage)"]
    docs["documents + document_revisions<br/>phoenix.sessions, phoenix.tool_usage,<br/>pi.usage, pi.live, pi.persona, pi.role"]
    entries["entries<br/>assistant/tool/model messages per conversation"]
    tasks["tasks + submissions<br/>phoenix.subagent, cron, boot notices"]
  end
  mem["memory.sqlite<br/>MEMORY.md + daily notes (FTS5)"]
  tg["telegram.sqlite<br/>channel state"]
  cfg["phoenix.config.json<br/>model, tools, roles, telegram, code mode"]
  hist["deploy-history.jsonl<br/>boot, swap, rollback, backup"]
  ws["/home/phoenix/workspace<br/>repo clone, personas/, skills/"]

  docs --- entries
  entries --- tasks
```

Owners: `packages/core/src/{session-contract,session-supervisor,tool-usage,roles,personas,phoenix-config*.ts}`,
`packages/agent/src/sessions/state.ts`, `packages/memory/src/{storage,extension}.ts`,
`packages/watchdog/src/audit-backups.ts`.

## Keeping these honest

These diagrams are prose with a shape. If a change moves a box, update the picture in the same PR —
`docs:check` will not catch a stale arrow, only a missing doc update. The file names in each caption
are the contract: if a path disappears, the diagram is wrong.
