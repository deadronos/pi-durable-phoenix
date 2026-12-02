import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  type ConversationId,
  type EntryId,
  type Harness,
} from "@earendil-works/pi-durable";
import { textOf } from "@pi-phoenix/core";

/** Text of an assistant entry's message, and the read used by tasks that settle out of band. */
export function extractTextFromEntry(entry: { model?: readonly unknown[] } | undefined): string {
  const message = entry?.model?.[0] as { content?: readonly unknown[] } | undefined;
  return textOf(message);
}

export async function readConversationEntryText(
  harness: Harness,
  conversationId: ConversationId,
  entryId: EntryId,
): Promise<string> {
  const conversation = await harness.conversation(conversationId, BACKGROUND_CONTEXT);
  if (conversation === undefined) return "";
  const entry = await conversation.commit(
    (tx) => tx.entry(AssistantEntry, entryId),
    BACKGROUND_CONTEXT,
  );
  return extractTextFromEntry(entry);
}
