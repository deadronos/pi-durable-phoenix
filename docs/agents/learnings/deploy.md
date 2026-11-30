# Learnings: Deploy

2026-11-30T16:15Z [docker, deploy-report]
Inside the Docker container, `/app` (the image tree) has no `.git` directory, and `PHOENIX_WORKSPACE_DIR` (`/home/phoenix/workspace`) is the parent directory of the cloned repo (`pi-durable-phoenix`), not the git root itself. Fix (#17): probe one level down inside `PHOENIX_WORKSPACE_DIR` in `findGitRoot()` (`packages/core/src/deploy-report.ts`) to resolve git metadata for `/deploy` drift checks.
