# Deploy & Runtime Operations

## Local Docker Redeploy

From a clean checkout, build the image before stopping the worker. Stage its agent code in the alternate slot while the service is stopped.

```bash
docker compose build phoenix
docker compose stop phoenix
docker compose run --rm --no-deps --pull never -T --user phoenix --entrypoint node phoenix \
  packages/watchdog/src/bootstrap.ts --stage-candidate
# Use the candidate slot printed above in place of <candidate-slot>.
docker compose run --rm --no-deps --pull never -T --user phoenix --entrypoint node phoenix \
  packages/watchdog/src/bootstrap.ts --activate-slot <candidate-slot>
docker compose up -d --no-build --force-recreate phoenix
docker exec pi-phoenix curl -fsS http://127.0.0.1:3030/healthz
```

Check the reported slot and generation against the activation output. Watchdog can fall back to the previous slot if the candidate fails to boot. Use the same Compose files for every command in Tailscale mode. The in-container health request also works without a published port.

## Host Deploy Broker (`deploy/host-deploy-broker.ts`)

- The agent container has no Docker socket. Its bind-mounted queue `./.phoenix-broker` carries requests and results. The Watchdog supervises crashes inside the same container, where the agent user has passwordless sudo.
- `phoenix_request_rebuild` opens a Telegram approval prompt and then queues the request. The broker's default watcher only previews requests. On the host, inspect the pending request and authorize its exact ID and digest.

  ```bash
  node deploy/host-deploy-broker.ts --once
  node deploy/host-deploy-broker.ts --approve <id> <digest>
  ```

- The host validates the request age, cooldown, allowed ref, and clean working tree. Cooldown history stays in the host Git metadata directory. A commit SHA must be reachable from `origin/main` and match the actual checkout after the fast-forward. Restart any existing host broker watcher when upgrading so it uses the host approval workflow.
- Host approvals run one deploy at a time. If the broker was forcibly terminated, inspect the current container and slot before removing the empty `phoenix-broker/deploy-active` directory under the host Git directory.
- With slot updates enabled, the broker preserves the previous slot, stages the new agent while the service is stopped, and checks readiness for the activated slot and generation. On failure it restores the prior slot and image, then waits for the restored worker before reporting a rollback.
- Docker health checks require a fresh heartbeat for the live worker. The dashboard remains available while the worker is down.

## Agent Docs in the Image and in Slots

`Dockerfile` copies `AGENTS.md`, `docs/` and `scripts/` into `/app`; `seedSlot()` in `packages/watchdog/src/bootstrap.ts` copies the same files into each slot. Both are required for `pnpm docs:check` to run where agents actually work:

- `/app` has no `.git`, so `scripts/check-agent-docs.ts` falls back to a working-tree diff for its doc-drift rules.
- Slots carry `AGENTS.md` + `docs/` + `scripts/` and a `docs:check` script in their root `package.json`, so a self-editing agent can read the guidance and validate its own doc updates before `phoenix_request_swap`.
- Regression guard: `packages/watchdog/test/bootstrap.test.ts` asserts both the seeded slot contents and the `COPY` lines in the `Dockerfile`. Adding a new root-level doc or script means adding it in three places: `Dockerfile`, `seedSlot()`, and that test.

## Key Runtime Gotchas

- **`NODE_ENV=production` in Docker:** `Dockerfile` sets `ENV NODE_ENV=production`. Any `pnpm install` invoked at runtime (such as `seedSlot()` in `bootstrap.ts`) must override `NODE_ENV=development` (and unset `npm_config_production`) or pnpm will omit `devDependencies` (`oxlint`, `oxfmt`, `typescript`).
- **No `.git` in `/app`:** The Docker image copies source files without `.git`. `deploy-report.ts` resolves git metadata from the workspace clone under `PHOENIX_WORKSPACE_DIR` (`/home/phoenix/workspace/pi-durable-phoenix`), probing one directory level down.
- **Persistent volumes:** `phoenix_runtime` (`/app/runtime`), `phoenix_home` (`/home/phoenix`), `phoenix_opt` (`/opt/phoenix`), `phoenix_pnpm_store` (`/pnpm-store`). Rebuilding the image leaves the persistent slots in place. Use the staged redeploy above to update agent code and toolchain while preserving the previous slot. `bootstrap.ts --force` replaces both slots and is reserved for an intentional reset.
- **Custom system packages:** Persist container `apt` installs in `/app/runtime/data/init.sh` (replayed by `deploy/entrypoint.sh` on boot) or add to `deploy/apt-packages.txt`.
