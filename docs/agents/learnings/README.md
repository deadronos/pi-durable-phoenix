# Agent Learnings

Per-topic, append-only log of non-obvious bugs, environment quirks, and verified fixes encountered while working on `pi-durable-phoenix`.

## Topic Files

- [toolchain.md](toolchain.md) — TypeScript 7, Oxlint, Oxfmt, pnpm workspaces, slot preflight
- [runtime.md](runtime.md) — Pi Durable, Telegram/grammY, approvals, SQLite, Watchdog IPC
- [deploy.md](deploy.md) — Docker, Tailscale, host deploy broker, `/deploy` drift detection

Add a new `<topic>.md` file here when a recurring area doesn't fit an existing topic, and list it above.

## Entry Format

Every entry is **one timestamp line** (`YYYY-MM-DDTHH:MMZ`, optional `[tags]`) followed immediately by the concise learning text, separated from other entries by a blank line:

```markdown
2026-11-30T17:05Z [preflight]
Symptom: `phoenix_preflight` failed with `Command "oxlint" not found` in freshly seeded slots.
Fix: Seed a private slot-root `package.json` with the dev toolchain and force `NODE_ENV=development` during `pnpm install`.
```

## Consolidation Workflow

When `pnpm docs:check` warns that a topic file has **≥ 8 entries**, total learnings reach **≥ 15 entries**, or an entry is **> 30 days old**:

1. Offer to consolidate with the user.
2. Promote durable rules/gotchas into the canonical `docs/agents/*.md` files (`tech-stack.md`, `architecture.md`, `conventions.md`, or `deploy-and-runtime.md`).
3. Remove promoted entries from the topic file (keep only still-raw or recent situational notes).
