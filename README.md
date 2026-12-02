# `pi-durable-phoenix`

A self-modifying, crash-resilient personal AI agent built on **`@earendil-works/pi-durable`**, **Telegram (`grammy`)**, and an isolated **Blue/Green Watchdog supervisor**.

See [docs/DESIGN.md](docs/DESIGN.md) for the full architecture, lifecycle flows, and safety guardrails.

## Stack

- **Node.js `>= 22.19`** (native `node:sqlite` + native TypeScript execution, no build step)
- **TypeScript 7** (`tsc --noEmit` pre-flight typechecking)
- **Oxlint & Oxfmt** (fast Rust linting and formatting gates)
- **pnpm** workspace + isolated per-slot dependencies

## Quick Start

1. **Install dependencies:**

   ```bash
   pnpm install
   ```

2. **Configure environment:**

   ```bash
   cp .env.example .env
   # Edit .env with TELEGRAM_BOT_TOKEN, ALLOWED_TELEGRAM_USER_ID, PI_PROVIDER, PI_MODEL_ID, and your API key
   ```

3. **Bootstrap the Blue/Green runtime slots:**

   ```bash
   pnpm bootstrap:slots
   ```

4. **Start the Watchdog supervisor (which launches the active slot):**

   ```bash
   pnpm start
   ```

5. **Open the Watchdog Dashboard:**
   Visit `http://127.0.0.1:3030` for live Blue/Green slot status, streaming logs, crash diagnostics, and manual Swap / Restart / Rollback controls.

6. **Run checks & tests:**
   ```bash
   pnpm check   # TypeScript 7 typecheck + oxlint + oxfmt --check
   pnpm test    # End-to-end Pi Durable + Blue/Green Watchdog + Dashboard tests
   ```

## Docker & Tailscale Deployment

Running `pi-phoenix` in Docker isolates the host OS while giving the agent full control of its own container environment:

- **Passwordless `sudo` inside the container:** The `phoenix` user can install system packages (`sudo apt-get install -y ...`), and runs in the same container as the Watchdog. Host rebuilds require [host-side authorization](docs/agents/deploy-and-runtime.md#host-deploy-broker-deployhost-deploy-brokerts).
- **Configurable pre-installed packages:** Edit [deploy/apt-packages.txt](deploy/apt-packages.txt) (`gh`, `btop`, `jq`, `ripgrep`, etc.) and [deploy/npm-packages.txt](deploy/npm-packages.txt) (`@earendil-works/pi-coding-agent`, etc.) — or set `EXTRA_APT_PACKAGES` / `EXTRA_NPM_PACKAGES` in `.env` — and rebuild.
- **Persistent volumes:**
  - `phoenix_runtime` (`/app/runtime`) — Blue/Green slots, the harness and Telegram delivery databases, and optional `/app/runtime/data/init.sh` (re-run on container start to replay custom `apt` packages across image rebuilds).
  - `phoenix_home` (`/home/phoenix`) — Persistent home dir (`~/.local/bin`, `~/.config`, `~/workspace`).
  - `phoenix_opt` (`/opt/phoenix`) — Persistent custom tools/binaries on `PATH`.
  - `phoenix_pnpm_store` (`/pnpm-store`) — Shared pnpm store for fast staging-slot installs.

```bash
# Local Docker (dashboard bound to 127.0.0.1:3030 only)
docker compose up -d --build

# Private Tailnet HTTPS via Tailscale sidecar (zero host ports exposed)
# Set TS_AUTHKEY in .env first, then:
docker compose -f docker-compose.yml -f docker-compose.tailscale.yml up -d --build
# Dashboard is now available privately at https://pi-phoenix.<your-tailnet>.ts.net
```

## Telegram Commands

The same table powers `/help` and the phone ☰ menu (`setMyCommands`); this list is hand-written and a
test compares it with that table (`packages/channel-telegram/test/commands.test.ts`), so drift fails CI.
Anything that is not a command is just a message to the agent.

**Everyday**

- `/start` — Greeting plus the shared status block (slot, staging, model, config health, tools, thinking, backups)
- `/status` — Role, conversation id, persona, then the same status block as `/start`
- `/help` — This list
- `/compact [instructions]` — Compact conversation history
- `/reset [handoff]` — Start a fresh context (with optional handoff note)
- `/steer <message>` — Inject a steering message into an active run
- `/abort` — Abort the active run
- `/usage` — Token usage and cost so far

**Deploy**

- `/deploy` — Deploy report (UTC timestamps): recent boot/swap/rollback events, code drift between the live slot, the image template and `origin/main`, and every warning (owner-only)
- `/rebuild [ref]` — Queue a host rebuild request for `ref` (default `main`). This does **not** rebuild: the host deploy broker only runs a request the owner approves on the host with `node deploy/host-deploy-broker.ts --approve <id> <digest>` (owner-only)

**Data & config**

- `/backup [now]` — List SQLite backup sets, or create one now (owner-only)
- `/config` — View the active hot-reloaded `phoenix.config.json` with secrets redacted (owner-only)
- `/roles` — List user roles (`owner`, `trusted`, `guest`) (owner-only)
- `/allow <userId> [trusted|guest|owner]` — Grant or update a user role (owner-only)
- `/revoke <userId>` — Revoke user access (owner-only)
- `/persona [name]` — List or switch the active persona (`AGENTS.md`, `SOUL.md`, `USER.md`, `MEMORY.md`, `HEARTBEAT.md`); owners can create new personas

**Sessions & memory**

- `/agents [lease [--break] | prune [--dry-run]]` — Sessions with state, kind, model, usage, liveness and retention plan (owner-only)
- `/agent <session-key> <message>` — Message a running subagent session (owner-only)
- `/resume <session-key>` — Resume a subagent that stopped at its tool-round cap, on the context it left behind (owner-only)
- `/memory [query]` — List or full-text search `MEMORY.md` and daily `memory/*.md` notes (owner-only)
- `/skill list|search <query>|show <name>|invoke <name> [JSON]|drafts|show-draft <id>|approve <id> [name]|reject <id>` — Reusable workflow skills; invocation and draft approval are owner-only

**Integrations**

- `/plugins [reload]` — List or hot-reload Pi Durable plugins from `~/workspace/plugins` without restarting (owner-only)
- `/mcp [reload]` — Inspect or reconnect stdio MCP servers configured in `phoenix.config.json` (owner-only)
- `/cron [list|add <sched>|<prompt>|remove <id>]` — Manage durable recurring cron jobs (owner-only)
- `/heartbeat [on|off]` — Toggle or inspect proactive `HEARTBEAT.md` checks (owner-only)
