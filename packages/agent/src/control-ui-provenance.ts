import type { EntryRecord, InputEntry } from "@earendil-works/pi-durable";
import {
  normalizeProvenance,
  provenanceSource,
  type MessageOrigin,
  type OriginSource,
  type UserRole,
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
 * Channel + role of a submitted turn (#76), inferred from the request-id convention the channels
 * already use (`tg:` for Telegram, `web:`/`browser:` for the Control UI). Shared by
 * `runtime.prompt()` and the Control UI chat task so both stamp the same origin.
 */
export function promptOrigin(requestId: string | undefined, role: UserRole): MessageOrigin {
  if (requestId?.startsWith("web:") || requestId?.startsWith("browser:")) {
    return { source: "browser", role };
  }
  if (requestId?.startsWith("tg:") || requestId?.startsWith("telegram:")) {
    return { source: "telegram", role };
  }
  // Neither convention: claiming "telegram" for an unknown id put a wrong badge on the turn
  // (and would credit the owner channel for input it never sent).
  return { source: "system", role };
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
