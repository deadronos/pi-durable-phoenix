# `@pi-phoenix/channel-telegram`

The grammY-based Telegram channel adapter for Phoenix.

## Ownership

- **Command surface** — `TELEGRAM_COMMAND_GROUPS` is the single source of truth for `/help` and Telegram's command menu.
- **Formatting & redaction** — Owns Telegram-specific rendering (`formatStatusLines`, `formatSessionBlocks`, chunked replies, live progress edits, inline approval keyboards) and the user-visible redaction choke point (`redactText` / `redactAndClamp` before chunking).
- **Durable delivery & receipts** — Persists inbound updates and outbound delivery chunks in `runtime/data/telegram.sqlite` (WAL mode) so replies, proactive cron output, and boot notices survive restarts without losing progress.

## Boundary Rule

Keep Telegram commands, formatting, and delivery receipts inside this package. Do not introduce a premature shared channel interface while Telegram is the only chat adapter; revisit only when a second channel adapter provides concrete requirements.

## Commands

- `pnpm --filter @pi-phoenix/channel-telegram typecheck`
- `node --test packages/channel-telegram/test/*.test.ts`

See [docs/agents/architecture.md](../../docs/agents/architecture.md) for Telegram delivery and boundary details.
