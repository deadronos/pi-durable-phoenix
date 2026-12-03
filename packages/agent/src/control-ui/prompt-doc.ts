import { defineDoc } from "@earendil-works/pi-durable";
import type { ControlUiPromptRecord } from "@pi-phoenix/core";

/** Durable deduplication state for Control UI chat requests. */
export const ControlUiPromptDoc = defineDoc<{ requests: Record<string, ControlUiPromptRecord> }>({
  kind: "phoenix.control_ui_prompts",
  version: 1,
  scope: "session",
  initial: () => ({ requests: {} }),
  checkpointWhen: () => false,
});
