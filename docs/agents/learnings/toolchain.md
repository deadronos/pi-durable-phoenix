# Learnings: Toolchain

2026-11-30T17:05Z [preflight, pnpm, oxlint]
`phoenix_preflight` failed on freshly seeded workspace slots for two independent reasons: (1) `seedSlot()` did not write a root `package.json`, so root devDependencies (`oxlint`, `oxfmt`) were never installed, and in Docker `NODE_ENV=production` caused `pnpm install` to skip devDependencies; (2) `.oxlintrc.json` and `.oxfmtrc.json` used `node_modules/**` instead of `**/node_modules/**`, causing oxlint to scan vendored `packages/*/node_modules` (14k+ errors). Fix (#16/#18): seed a private slot-root `package.json` with `@types/node`, `oxfmt`, `oxlint`, `typescript`, override `NODE_ENV=development` during slot `pnpm install --prefer-offline`, and use recursive `**/node_modules/**`, `**/dist/**`, `**/.git/**` ignores.
