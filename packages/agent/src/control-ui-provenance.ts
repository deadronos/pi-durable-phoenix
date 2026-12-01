import type { EntryRecord, InputEntry } from "@earendil-works/pi-durable";
import type { ControlUiTranscriptEntry } from "@pi-phoenix/core";

const INPUT_KIND = "phoenix.channel_input";
type Source = ControlUiTranscriptEntry["source"];

/** Attach only the channel label to newly admitted Pi Durable inputs. */
export function controlUiInputEntry(source: Exclude<Source, "unknown">): InputEntry {
  return { kind: INPUT_KIND, data: source };
}

export function controlUiPromptEntry(requestId: string | undefined): InputEntry | undefined {
  if (requestId?.startsWith("tg:")) return controlUiInputEntry("telegram");
  if (requestId?.startsWith("web:") || requestId?.startsWith("browser:")) {
    return controlUiInputEntry("browser");
  }
  return undefined;
}

export function sourceOf(entry: EntryRecord): Source {
  if (
    entry.kind === INPUT_KIND &&
    (entry.data === "telegram" ||
      entry.data === "browser" ||
      entry.data === "cron" ||
      entry.data === "subagent")
  ) {
    return entry.data;
  }
  return "unknown";
}
