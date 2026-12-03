# `@pi-phoenix/core`

Shared contracts, pure policy helpers, and storage/IPC utilities consumed across Phoenix workspace packages.

## Entry Points

- `src/index.ts` (`@pi-phoenix/core`) — Full package surface for `@pi-phoenix/agent` and `@pi-phoenix/channel-telegram`.
- `src/node.ts` — **Node-only entry point** imported by `@pi-phoenix/watchdog` via relative path. Every module re-exported here must keep its transitive value-import graph free of bare specifiers (Node built-ins and relative `./` imports only; type-only imports are erased). Enforced by `packages/watchdog/test/builtin-imports.test.ts`.

## Ownership

- **IPC & atomic I/O** (`src/ipc.ts`) — Slot, heartbeat, swap, and rebuild path/JSON contracts plus `writeFileAtomic` / `writeJsonAtomic`.
- **Control UI contracts** (`src/control-ui.ts`, `src/control-ui-prompt-doc.ts`) — Shared snapshot, session projection, and chat wire types (`ControlUiPromptDoc` is kept in `src/control-ui-prompt-doc.ts` and excluded from `src/node.ts` so `@pi-phoenix/watchdog` never imports `@earendil-works/pi-durable`).
- **Config & rules** (`src/phoenix-config*.ts`) — Closed-set schema validation, recursive section defaults, file-backed store, and dependency-free rules shared with the dashboard.
- **Redaction** (`src/redact.ts`) — Secret pattern matching, offset-based masking, and config-tree credential scrubbing.
- **Backups** (`src/backups.ts`, `src/backups/`) — Coherent `VACUUM INTO` backup sets, manifests, `PRAGMA integrity_check`, retention, and audit readers.
- **Credentials & auth audit** (`src/opencode-credentials.ts`, `src/auth-audit.ts`) — OpenCode key resolution precedence, fingerprint-only warnings, and `auth-audit.jsonl` logging.
- **Deploy report contracts** (`src/deploy-report.ts`) — Shared `DeployReport` and `TreeDiff` types, the scan-cap constant, and `DEPLOY_PACKAGES` inventory used by the agent.
- **Narrow cross-package contracts** — `session-contract.ts`, `session-supervisor.ts` (`sessionIsWedged` + config), `roles.ts`, `untrusted.ts`, `origin.ts`, `tool-policy.ts`, `thinking.ts`, `content.ts`, `bounded-bytes.ts`, `desktop.ts`, and `decision-model.ts`.

## Commands

- `pnpm --filter @pi-phoenix/core typecheck`
- `node --test packages/core/test/*.test.ts`

See [docs/agents/architecture.md](../../docs/agents/architecture.md) for package boundary rules.
