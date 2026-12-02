import { defineDoc } from "@earendil-works/pi-durable";

import type { ControlUiPromptRecord } from "./control-ui.ts";

/**
 * Durable state for browser prompts (#112).
 *
 * Kept in its own module because `defineDoc` is a **value** import from the SDK, evaluated at module
 * scope. `control-ui.ts` holds the Control UI contract (constants and pure helpers) that
 * `packages/watchdog` imports, and the watchdog must not load the agent's SDK — it exists to serve
 * the dashboard while agent code is broken (#139 review). Only the agent imports this file; see the
 * boundary note in `docs/agents/architecture.md`.
 */
export const ControlUiPromptDoc = defineDoc<{ requests: Record<string, ControlUiPromptRecord> }>({
  kind: "phoenix.control_ui_prompts",
  version: 1,
  scope: "session",
  initial: () => ({ requests: {} }),
  checkpointWhen: () => false,
});
