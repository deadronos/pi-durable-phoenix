import { indentAsset, joinScriptParts, readUiAsset } from "./dashboard-ui-assets.ts";

/**
 * The Control UI client, as real JavaScript instead of one 2,233-line template literal.
 *
 * These files are **plain scripts, not modules**, and they are concatenated in this order and
 * served inside one inline `<script>`. That is deliberate: the dashboard has no bundler and no
 * external dependency, the browser must run it from a single inline block (module scripts are
 * deferred, which would change when the shell is wired up), and the view tests evaluate each view
 * factory in isolation from the *served text*. Plain scripts in one `tsc` program share one global
 * scope, so `checkJs` still catches a mis-spelled helper across the file boundary — the files are
 * split for humans, not for the browser.
 *
 * Load order matters: helpers before their callers, and `wiring.js` last because it reads the DOM
 * and starts the SSE streams. Reordering is a behaviour change.
 *
 * The parts contain no added header comments, so the assembled script is byte-for-byte what the
 * template literal used to produce; the feature suites under `packages/watchdog/test/dashboard-ui-*.test.ts`
 * pin the markers they slice on.
 */
/** Exported so the asset test can assert the manifest is complete and ordered. */
export const CONTROL_UI_CLIENT_PARTS = [
  // Preference model, the shared async-state renderer, and preference loading.
  "client/preferences.js",
  // Applying preferences: workspace modes, panels, mobile sheets, theme, route switching.
  "client/workspace.js",
  // Dashboard token, bootstrap retry/backoff, token-aware `apiFetch`.
  "client/transport.js",
  // Shared runtime DOM element references used by the runtime panels.
  "client/runtime-elements.js",
  // Reconnect log reconciliation, filtering, rendering, and log controls.
  "client/runtime-logs.js",
  // Snapshot dispatch, bootstrap and the SSE connection.
  "client/runtime.js",
  // Shared Control UI view helpers.
  "client/shared.js",
  // Confirmed actions and usage, backup, and audit panels.
  "client/runtime-operations.js",
  // OpenCode credential settings.
  "client/runtime-credentials.js",
  // Runtime behavior config editor.
  "client/runtime-behavior-config.js",
  // Chat view factory.
  "client/views/chat.js",
  // Sessions view factory.
  "client/views/sessions.js",
  // Sessions validation, comparison, and rendering helpers.
  "client/views/sessions-render.js",
  // Element table, view construction, first route, bootstrap.
  "client/wiring.js",
] as const;

let assembled: string | undefined;

export function renderDashboardClient(): string {
  assembled ??= indentAsset(
    joinScriptParts(CONTROL_UI_CLIENT_PARTS.map((part) => readUiAsset(part))),
    "      ",
  );
  return assembled;
}
