# Deploy & Runtime Operations

## Local Docker Redeploy

Standard redeploy from `main` (matches `deploy/host-deploy-broker.ts`):

```bash
docker compose up -d --build
docker exec -u phoenix pi-phoenix node packages/watchdog/src/bootstrap.ts --force
docker compose restart phoenix
curl -fsS http://127.0.0.1:3030/healthz
```

For Tailscale HTTPS sidecar mode, add `-f docker-compose.yml -f docker-compose.tailscale.yml`.

## Host Deploy Broker (`deploy/host-deploy-broker.ts`)

- The container has **no `docker.sock`**. Instead, `./.phoenix-broker` is bind-mounted to `/app/runtime/broker`.
- `phoenix_request_rebuild` (always owner-approved via Telegram) writes `rebuild-request.json` for the host broker.
- The host broker validates `approvedByOwner`, ref allowlist (`main`, `origin/main`, or 40-char ancestor SHA), clean host working tree, cooldown, and request age; rebuilds, optionally force-resyncs slots, verifies `/healthz`, and rolls back to the previous image tag on failure.

## Agent Docs in the Image and in Slots

`Dockerfile` copies `AGENTS.md`, `docs/` and `scripts/` into `/app`; `seedSlot()` in `packages/watchdog/src/bootstrap.ts` copies the same files into each slot. Both are required for `pnpm docs:check` to run where agents actually work:

- `/app` has no `.git`, so `scripts/check-agent-docs.ts` falls back to a working-tree diff for its doc-drift rules.
- Slots carry `AGENTS.md` + `docs/` + `scripts/` and a `docs:check` script in their root `package.json`, so a self-editing agent can read the guidance and validate its own doc updates before `phoenix_request_swap`.
- Regression guard: `packages/watchdog/test/bootstrap.test.ts` asserts both the seeded slot contents and the `COPY` lines in the `Dockerfile`. Adding a new root-level doc or script means adding it in three places: `Dockerfile`, `seedSlot()`, and that test.

## Key Runtime Gotchas

- **`NODE_ENV=production` in Docker:** `Dockerfile` sets `ENV NODE_ENV=production`. Any `pnpm install` invoked at runtime (such as `seedSlot()` in `bootstrap.ts`) must override `NODE_ENV=development` (and unset `npm_config_production`) or pnpm will omit `devDependencies` (`oxlint`, `oxfmt`, `typescript`).
- **No `.git` in `/app`:** The Docker image copies source files without `.git`. `deploy-report.ts` resolves git metadata from the workspace clone under `PHOENIX_WORKSPACE_DIR` (`/home/phoenix/workspace/pi-durable-phoenix`), probing one directory level down.
- **Persistent volumes:** `phoenix_runtime` (`/app/runtime`), `phoenix_home` (`/home/phoenix`), `phoenix_opt` (`/opt/phoenix`), `phoenix_pnpm_store` (`/pnpm-store`). Rebuilding the image does **not** automatically overwrite already-seeded Blue/Green slots — run `bootstrap.ts --force` when slot code or slot toolchain must match the new image.
- **Custom system packages:** Persist container `apt` installs in `/app/runtime/data/init.sh` (replayed by `deploy/entrypoint.sh` on boot) or add to `deploy/apt-packages.txt`.
