import type { EntryRecord, InputEntry } from "@earendil-works/pi-durable";
import {
  normalizeProvenance,
  provenanceSource,
  type MessageOrigin,
  type OriginSource,
} from "@pi-phoenix/core";

const INPUT_KIND = "phoenix.channel_input";

/**
 * Durable provenance of an admitted input (#76): channel **and** identity, in the entry's `data`.
 * Legacy entries carry a bare source string and stay readable through {@link sourceOf}.
 */
export function originEntry(origin: MessageOrigin): InputEntry {
  return { kind: INPUT_KIND, data: origin };
}

/** Channel-only shorthand, kept for call sites that know nothing else. */
export function controlUiInputEntry(source: Exclude<OriginSource, "unknown">): InputEntry {
  return originEntry({ source });
}

/**
 * Provenance for a plain `runtime.prompt()` submission, inferred from the request id convention the
 * channels already use (`tg:` for Telegram, `web:`/`browser:` for the Control UI).
 */
export function controlUiPromptEntry(requestId: string | undefined): InputEntry | undefined {
  if (requestId?.startsWith("tg:")) return controlUiInputEntry("telegram");
  if (requestId?.startsWith("web:") || requestId?.startsWith("browser:")) {
    return controlUiInputEntry("browser");
  }
  return undefined;
}

/** The channel label the Control UI transcript renders. */
export function sourceOf(
  entry: EntryRecord,
): "telegram" | "browser" | "cron" | "subagent" | "unknown" {
  if (entry.kind !== INPUT_KIND) return "unknown";
  return provenanceSource(entry.data);
}

/** Full origin of an admitted input, when it was recorded. */
export function originOf(entry: EntryRecord): MessageOrigin | undefined {
  if (entry.kind !== INPUT_KIND) return undefined;
  return normalizeProvenance(entry.data);
}
