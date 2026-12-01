# Learnings: Toolchain

2026-11-30T17:05Z [preflight, pnpm, oxlint]
`phoenix_preflight` failed on freshly seeded workspace slots for two independent reasons: (1) `seedSlot()` did not write a root `package.json`, so root devDependencies (`oxlint`, `oxfmt`) were never installed, and in Docker `NODE_ENV=production` caused `pnpm install` to skip devDependencies; (2) `.oxlintrc.json` and `.oxfmtrc.json` used `node_modules/**` instead of `**/node_modules/**`, causing oxlint to scan vendored `packages/*/node_modules` (14k+ errors). Fix (#16/#18): seed a private slot-root `package.json` with `@types/node`, `oxfmt`, `oxlint`, `typescript`, override `NODE_ENV=development` during slot `pnpm install --prefer-offline`, and use recursive `**/node_modules/**`, `**/dist/**`, `**/.git/**` ignores.

2026-12-01T11:50Z [control-ui, template-literals]
Control UI client/session scripts are template literals in `packages/watchdog/src/dashboard-ui-client.ts` and `dashboard-ui-sessions.ts`, so a single-backslash escape such as `split("\n")` is evaluated at render time and shipped as a raw newline, making the whole inline script fail to parse (dashboard renders but never polls or connects). Fix: write `\\n` in those files, and keep the `renderDashboardHtml()` parse test in `packages/watchdog/test/dashboard-ui.test.ts` green.
