import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  CompactionEntry,
  type Conversation,
  type EntryId,
  type EntryRecord,
  ResetEntry,
} from "@earendil-works/pi-durable";
import {
  CONTROL_UI_TRANSCRIPT_LIMIT,
  type ControlUiTranscriptEntry,
  type ControlUiTranscriptPage,
  type ControlUiTranscriptRequest,
  normalizeControlUiTranscriptRequest,
  redactAndClamp,
  stripOriginMarker,
  textOf,
} from "@pi-phoenix/core";
import { sourceOf } from "./control-ui-provenance.ts";

const TEXT_LIMIT = 4_096;
// A second bounded window supplies provenance for replies whose prompt is just outside the page.
export const TRANSCRIPT_CONTEXT = CONTROL_UI_TRANSCRIPT_LIMIT;
const safeText = (text: string): string => redactAndClamp(text, TEXT_LIMIT);
const safeLabel = (text: string): string => redactAndClamp(text, 256);
type Source = ControlUiTranscriptEntry["source"];

/** Entries arrive in increasing ID order. Keep any unmapped bookkeeping out of the projection. */
export function transcriptPage(
  records: readonly EntryRecord[],
  limit: number,
  hasEarlier: boolean,
): ControlUiTranscriptPage {
  let runSource: Source | undefined;
  const entries = records.flatMap((entry): ControlUiTranscriptEntry[] => {
    const message = entry.model?.[0];
    const system = ResetEntry.is(entry) || CompactionEntry.is(entry);
    if (ResetEntry.is(entry)) runSource = undefined;
    if (message === undefined || message.role === "system") return [];
    let source: Source = (system ? undefined : runSource) ?? "unknown";
    if (!system && message.role === "user") {
      source = sourceOf(entry);
      runSource = runSource === undefined || runSource === source ? source : "unknown";
    }
    if (message.role === "assistant" && message.stopReason !== "toolUse") runSource = undefined;

    const raw =
      typeof message.content === "string" ? message.content : textOf({ content: message.content });
    // The transcript renders the origin as its own badge; the in-band marker is for the model only.
    const text = stripOriginMarker(raw);
    const role = system ? "system" : message.role === "toolResult" ? "tool" : message.role;
    if (text === "" && role !== "user" && role !== "tool") return [];
    return [
      {
        id: String(entry.id),
        role,
        text: safeText(text),
        source,
        timestamp: message.timestamp,
        ...(message.role === "toolResult" ? { toolName: safeLabel(message.toolName) } : {}),
      },
    ];
  });
  const visible = entries.slice(-limit);
  const hasOlderVisible = entries.length > visible.length;
  // A page consisting only of bookkeeping must still advance toward older history.
  const cursor =
    (hasOlderVisible ? visible[0]?.id : undefined) ??
    (hasEarlier && records.length > 0 ? String(records[0]!.id) : null);
  return { entries: visible, nextBefore: cursor };
}

export async function readTranscript(
  conversation: Conversation,
  request?: ControlUiTranscriptRequest,
): Promise<ControlUiTranscriptPage> {
  const { limit, before } = normalizeControlUiTranscriptRequest(request);
  if (before === "1") return { entries: [], nextBefore: null };
  const page = await conversation.entries(
    before === undefined ? {} : { maxEntryId: (Number(before) - 1) as EntryId },
    limit + TRANSCRIPT_CONTEXT,
    undefined,
    BACKGROUND_CONTEXT,
  );
  return transcriptPage(page.items.toReversed(), limit, page.next !== undefined);
}
