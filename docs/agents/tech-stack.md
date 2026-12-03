# Tech Stack

- **Runtime:** Node.js `>= 22.19` (Docker image uses `node:24-trixie`). Runs TypeScript directly via Node's native type-stripping — **no build/transpile step**.
- **Storage:** Built-in `node:sqlite` (SQLite with FTS5 in `@pi-phoenix/memory/storage` and online `VACUUM INTO` backups in `@pi-phoenix/backups`). No native SQLite npm addons.
- **Package Manager:** `pnpm` workspace (`pnpm-workspace.yaml`, currently `12.25.1` in CI/Docker).
- **Typechecking:** TypeScript 7 (`typescript@^7.0.2`) with `tsc --noEmit` across all workspace packages (`pnpm -r typecheck`, including `packages/watchdog/tsconfig.ui.json` for browser JS), plus a root `tsconfig.json` (`typecheck:root`) that typechecks `deploy/**/*.ts` and `scripts/**/*.ts` — no workspace tsconfig reached those before (#123). `pnpm typecheck` runs both.
- **Linting & Formatting:**
  - `oxlint` (`.oxlintrc.json`) — plugins `typescript`, `unicorn`, `oxc`, `import`; `correctness: error`, `suspicious: warn`. `pnpm lint` passes `--deny-warnings`, so a new warning fails CI exactly like an error; fix the code, do not add a disable comment.
  - `oxfmt` (`.oxfmtrc.json`) — double quotes, semicolons, `printWidth: 100`.
  - `.gitignore`, `.oxlintrc.json` and `.oxfmtrc.json` ignore the container's root-level `runtime/`
    data directory with **root-anchored** patterns (`/runtime/`, `/runtime/**`). The unanchored
    forms matched every nested directory of that name: during the #122 runtime split `.gitignore`'s
    `runtime/` silently kept `packages/agent/src/runtime/` out of the commit **and** out of oxlint's
    walk (it honours `.gitignore`), so `pnpm check` never saw those files while the slot preflight
    did. Anchor every ignore entry that names a root data directory.
  - Both configs **must** keep recursive ignores (`**/node_modules/**`, `**/dist/**`, `**/.git/**`) so workspace-layout slots do not lint/format nested package `node_modules`.
- **Testing:** Built-in `node:test` + `node:assert/strict` (`node --test packages/*/test/*.test.ts`).
- **Core Libraries:**
  - `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `@earendil-works/pi-schema`, `@earendil-works/chord`, `@earendil-works/pi-codemode` — durable agent execution, signals/approvals, schema definitions, Code Mode sandbox.
  - `@earendil-works/pi-mcp` supplies the stdio client. Phoenix maps configured tool registrations into the Durable registry.
  - `@earendil-works/pi-env` supplies the optional SSH-backed execution workspace.
  - `grammy` — Telegram bot transport (`@pi-phoenix/channel-telegram`).
- **Frontend:** The watchdog dashboard is a dependency-free HTML/CSS/JavaScript render (no Vite, Webpack, or npm build artifacts). The control shell (`packages/watchdog/src/dashboard-ui*.ts`) and its extracted browser assets (`packages/watchdog/src/ui/client/**/*.js`, `packages/watchdog/src/ui/styles/*.css`) assemble to a single `text/html` response from Node—no fetch-and-compile step in the browser. Browser preferences (theme, layout mode, collapsed regions, collapsed Overview panels, chat defaults) live in `localStorage` only; all durable state is served via `/api/*` endpoints and SSE (`/api/events`). Narrow rail surfaces use modal focus/inert behavior, and primary controls use theme-specific AA-contrast foreground ink.
- **Deployment:** Docker (`Dockerfile`, `docker-compose.yml`) with optional Tailscale HTTPS sidecar (`docker-compose.tailscale.yml`) and a host-side deploy broker (`deploy/host-deploy-broker.ts`).
