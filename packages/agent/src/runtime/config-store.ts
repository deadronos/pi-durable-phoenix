import { join } from "node:path";
import { type AgentConfig, appendAuditEvent, PhoenixConfigStore } from "@pi-phoenix/core";

/**
 * Creates the file-backed `PhoenixConfigStore` with deduplicated audit logging and owner
 * notification when an edited `phoenix.config.json` fails validation.
 */
export function createRuntimeConfigStore(
  config: AgentConfig,
  getOwnerNotifier: () => ((text: string) => Promise<void> | void) | undefined,
): PhoenixConfigStore {
  let lastConfigRejection = "";
  return new PhoenixConfigStore(config, {
    onRejected: ({ errors, effective }) => {
      // Dedupe by signature: a broken file is re-read on every mtime change, and nobody wants the
      // same four errors every time an editor saves.
      const signature = `${effective}|${errors.join("|")}`;
      if (signature === lastConfigRejection) return;
      lastConfigRejection = signature;
      appendAuditEvent(join(config.dataDir, "deploy-history.jsonl"), {
        timestamp: new Date().toISOString(),
        type: "error",
        slot: config.slot,
        generation: config.generation,
        summary: `Invalid phoenix.config.json (${effective === "defaults" ? "running on built-in defaults" : "keeping last valid values"}): ${errors.slice(0, 3).join("; ")}`,
        details: { errors, effective },
      });
      void getOwnerNotifier()?.(
        [
          "⚠️ phoenix.config.json is invalid — the edit was not applied.",
          ...errors.slice(0, 5).map((error) => `• ${error}`),
          "",
          effective === "defaults"
            ? "Running on built-in defaults (model, personas, roles and tools reverted)."
            : "Still running the last valid configuration.",
          "Fix the file and it reloads automatically; /status shows the current state.",
        ].join("\n"),
      );
    },
  });
}
