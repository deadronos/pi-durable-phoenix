# `pi-phoenix`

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

5. **Run checks & tests:**
   ```bash
   pnpm check   # TypeScript 7 typecheck + oxlint + oxfmt --check
   pnpm test    # End-to-end Pi Durable + Blue/Green Watchdog tests
   ```

## Telegram Commands

- `/status` — Show active slot, staging slot, generation, model, and PID
- `/steer <message>` — Inject a steering message into an active run
- `/abort` — Abort the active run
- `/compact [instructions]` — Compact conversation history
- `/reset [handoff]` — Start a fresh context (with optional handoff note)
