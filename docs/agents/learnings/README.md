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

A learning edit also counts as a doc update for the drift check — but only for the rule its topic
covers (`learningsTopics` in `scripts/check-agent-docs.ts`): `toolchain.md` → toolchain/config,
`deploy.md` → deploy/runtime, `runtime.md` → package architecture. An edit in an unrelated topic is a
warning, not an excuse.

## Consolidation log

### 2026-12-02 — all 14 open entries promoted (#123)

| Entry (topic)                                           | Promoted into                              |
| ------------------------------------------------------- | ------------------------------------------ |
| Slot seeding: root `package.json`, `NODE_ENV` (#16/#18) | `tech-stack.md`, `deploy-and-runtime.md`   |
| Dashboard template-literal backslash escaping           | `conventions.md`                           |
| Desktop input: drag unreliable, chromium flags (#78)    | `deploy-and-runtime.md`                    |
| Config section defaults / `sessions.retention` (#57)    | `deploy-and-runtime.md`, `architecture.md` |
| `findGitRoot()` probes one level down (#17)             | `deploy-and-runtime.md`                    |
| `AGENTS.md` + `scripts/` copied into image/slots (#22)  | `architecture.md`, `deploy-and-runtime.md` |
| macOS port 5900 + `chown` before `useradd` (#78)        | `deploy-and-runtime.md`                    |
| Retention `protected` vs "recent" in tests              | `conventions.md`                           |
| Phase/lease: `state: running` is not progress (#50)     | `sessions.md`                              |
| Session-key suffix bound vs stored keys                 | `sessions.md`                              |
| SSE write backpressure / coalescing                     | `architecture.md`                          |
| Live output: redact committed entries, not fragments    | `sessions.md`                              |
| Owner role required for shared session tools            | `sessions.md`                              |
| Credential stores and the audit trail (#131/#132)       | `deploy-and-runtime.md`                    |

The incident narratives (timestamps, symptom → cause → fix) remain in git history at the commits
that emptied the topic files; the durable rules now live in the canonical docs above.
