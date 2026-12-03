# Conventions

## TypeScript & Code Style

- **Native Node TS constraints (`tsconfig.base.json`):**
  - `erasableSyntaxOnly: true` — No TypeScript enums, parameter properties, or namespaces; use string unions and `as const` objects.
  - `verbatimModuleSyntax: true` — Always use `import type` for type-only imports.
  - `rewriteRelativeImportExtensions: true` — Use explicit `.ts` extensions on relative imports (e.g., `import { foo } from "./foo.ts"`).
  - `strict: true` and `noUncheckedIndexedAccess: true` — Guard array/record indexing.
- **Formatting & Linting:** Run `pnpm check` (`tsc --noEmit`, `oxlint`, `oxfmt --check .`) before committing. Use `pnpm fmt` to auto-format.
- **Zero-dependency Watchdog:** Keep `packages/watchdog` free of third-party runtime dependencies — only Node built-ins (`node:*`), its own files, and `packages/core/src/node.ts` (via relative path) — so supervisor startup and recovery never break due to `node_modules`.

## Filesystem & State Safety

- **Atomic writes:** Use temp-file + `renameSync` (see `writeJsonAtomic` in `packages/core/src/ipc.ts` and `packages/watchdog/src/state.ts`) for all IPC flags, deploy state, and broker requests/results.
- **Atomic slot seeding:** `seedSlot()` stages in a `.tmp-*` sibling directory and swaps atomically so interrupted installs never corrupt a live or staging slot.

## Watchdog Dashboard Sources

- The dashboard shell is rendered from TypeScript template literals, so a single backslash escape
  such as `split("\n")` is evaluated at render time and shipped as a raw newline, which makes the
  whole inline script fail to parse (the page renders but never polls or connects). Write `\\n`
  there, and keep the `renderDashboardHtml()` parse test in
  `packages/watchdog/test/dashboard-ui-shell.test.ts` green.

## Testing

- Place tests in `packages/<pkg>/test/*.test.ts` (or `scripts/*.test.ts` if added to the test glob).
- Use `node:test` and `node:assert/strict`, isolating filesystem state in `mkdtempSync(join(tmpdir(), "phoenix-..."))` with `try/finally` cleanup.
- Avoid network calls in unit tests; use `--prefer-offline` for pnpm workspace tests and local bare/init repos for git tests.
- A test may not depend on a **live** service in the default run: gate it behind an explicit env
  flag and give it its own `pnpm <name>:eval` script (`pnpm eval:decision` is the existing example).
  A service that is merely slow then produces a skip with a reason, never a red suite (#160).
- Retention tests: `planSessionPrune().protected` lists active, system-owned or explicitly kept
  sessions — a _recent_ session can be ineligible for pruning without appearing in that list, so
  assert on the action, not on membership of `protected`.

## Git, PRs & Doc Lockstep

- Do feature/fix work on a dedicated branch (e.g., `fix/<issue>-short-name`, `feat/<issue>-short-name`, `docs/<issue>-short-name`).
- Reference the issue in PR body (`Fixes #<num>`).
- Run `pnpm check`, `pnpm docs:check`, and `pnpm test` before opening a PR.
- Update the matching `docs/agents/*.md` file in the same PR whenever behavior, architecture, toolchain, or deployment changes.

## Durable Store & Task Rules

- `defineDoc<T extends JsonObject>` rejects `interface` record types — declare stored records and
  their nested objects as **type aliases**, otherwise `Record<string, X>` fails the constraint.
- `ConversationId` is a branded **number**: store it as `ConversationId`, never as `string`.
- `tx.createTask()` only _records_ a task; its definition must also be installed in the registry
  (`defineExtension({ tasks: [task] })`) or the scheduler never runs it (symptom: a session stuck
  `running` forever).
- The tool registry is built before the Harness exists: reach runtime services through a lazily
  bound proxy/closure rather than capturing them at construction.
- Commit host handoffs through `admit(tx, draft)` where admission and durable bookkeeping must succeed together. Keep transport receipts distinct from model submission IDs.
- Request ids are deduplication keys. Anything reusing a conversation (warm worker, retries) must
  scope `requestId` and `SubmissionSettled` keys by `runtime.taskId`, never by a counter that resets.
- A conversation created without an explicit `model` fails its first run with `no_model`.
- There is no conversation-deletion API: retention can only drop metadata rows, not transcripts.
