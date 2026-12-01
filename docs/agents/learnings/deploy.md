# Learnings: Deploy

2026-11-30T16:15Z [docker, deploy-report]
Inside the Docker container, `/app` (the image tree) has no `.git` directory, and `PHOENIX_WORKSPACE_DIR` (`/home/phoenix/workspace`) is the parent directory of the cloned repo (`pi-durable-phoenix`), not the git root itself. Fix (#17): probe one level down inside `PHOENIX_WORKSPACE_DIR` in `findGitRoot()` (`packages/core/src/deploy-report.ts`) to resolve git metadata for `/deploy` drift checks.

2026-11-30T17:20Z [docker, docs, image]
Symptom: `node scripts/check-agent-docs.ts` failed with `MODULE_NOT_FOUND` inside the container and `/app/AGENTS.md` did not exist, even though the repo had both. Cause: the `Dockerfile` only copied `packages`, `docs` and the entrypoint — root files (`AGENTS.md`, `scripts/`) were never in the image, and `seedSlot()` seeded neither. Fix (#22): `COPY AGENTS.md`/`COPY scripts`, seed `AGENTS.md` + `docs/` + `scripts/` into slots, add a `docs:check` script to the slot root package.json, and assert both in `bootstrap.test.ts`.

2026-12-01T15:40Z [docker, desktop, ports]
Image rebuild for #78 failed twice on this Mac host: (1) the Dockerfile `chown -R phoenix:phoenix /home/phoenix/desktop` ran before `useradd phoenix`, so `docker compose up -d --build` died with `chown: invalid user: 'phoenix:phoenix'` — create the desktop dirs in the useradd RUN instead; (2) publishing `127.0.0.1:5900` fails with `bind: address already in use` because macOS launchd owns 5900 (Screen Sharing), which also broke the broker's rollback recreate and left the service down. The compose host side is now 5901 -> container 5900.
