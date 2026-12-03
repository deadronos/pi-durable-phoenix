/**
 * The **node-only** surface of `@pi-phoenix/core`: the modules the watchdog (supervisor) shares with
 * the agent, and nothing else.
 *
 * The watchdog must boot and serve the dashboard while *agent* code — and the agent's dependency
 * tree — is broken. That promise only holds if its import graph is small and mechanically checked,
 * so every module re-exported here must be free of bare specifiers in its value-import graph:
 * node builtins and relative imports inside `core/src` only. Type-only imports are fine, because
 * Node's type stripping erases them before anything loads.
 *
 * `packages/watchdog/test/builtin-imports.test.ts` enforces both halves: this file (and its
 * transitive relative imports) may contain no bare specifier, and the watchdog may import nothing
 * from outside `packages/watchdog/src` except this entry point.
 *
 * Why a relative path instead of a `@pi-phoenix/core/node` subpath export: the watchdog is started
 * as `node packages/watchdog/src/watchdog.ts` with no build step, so a bare specifier would make
 * its boot depend on `node_modules` resolution — the very thing that is broken when the agent's
 * dependencies are. The boundary is therefore an explicit path to one file, and the test is what
 * keeps it honest.
 */
export * from "./auth-audit.ts";
export * from "./bounded-bytes.ts";
export * from "../../backups/src/index.ts";
export * from "./control-ui.ts";
export * from "./opencode-credentials.ts";
export { readJsonIfExists, removeFileIfExists, writeJsonAtomic } from "./ipc.ts";
export {
  isLoopGuardThresholdOrderValid,
  isTelegramThinkingDisplayValue,
  TELEGRAM_THINKING_DISPLAY_VALUES,
} from "./phoenix-config-rules.ts";
