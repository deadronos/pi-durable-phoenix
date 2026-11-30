/**
 * One place for reading assistant-message content parts.
 *
 * pi-ai models reasoning as `{ type: "thinking", thinking, redacted? }` and answers as
 * `{ type: "text", text }`; before this helper three call sites walked that shape
 * independently (runtime text, runtime reasoning, cron text), which is exactly the kind of
 * drift the pi-durable alignment guide warns about.
 */

type ContentBlock = { type?: unknown } & Record<string, unknown>;

function contentOf(message: { content?: readonly unknown[] } | undefined): ContentBlock[] {
  if (message === undefined || !Array.isArray(message.content)) return [];
  return message.content.filter(
    (block): block is ContentBlock => typeof block === "object" && block !== null,
  );
}

/** Concatenated text parts of an assistant message. */
export function textOf(message: { content?: readonly unknown[] } | undefined): string {
  return contentOf(message)
    .filter((block): block is ContentBlock & { text: string } => typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

/**
 * Reasoning parts, skipping parts the provider redacted (safety filtering): those carry an
 * opaque encrypted payload and must never be shown.
 */
export function thinkingOf(message: { content?: readonly unknown[] } | undefined): string {
  return contentOf(message)
    .filter(
      (block): block is ContentBlock & { thinking: string } =>
        block.type === "thinking" && typeof block.thinking === "string" && block.redacted !== true,
    )
    .map((block) => block.thinking.trim())
    .filter((text) => text.length > 0)
    .join("\n\n");
}
