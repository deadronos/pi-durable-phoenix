import { redactText } from "@pi-phoenix/core";
import { GrammyError } from "grammy";
import type { TelegramDeliveryQueue } from "./delivery.ts";

export const TELEGRAM_MAX_MESSAGE_LEN = 4_000;

export function splitTelegramMessage(text: string): string[] {
  if (text.trim().length === 0) {
    return [];
  }
  if (text.length <= TELEGRAM_MAX_MESSAGE_LEN) {
    return [text];
  }
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > TELEGRAM_MAX_MESSAGE_LEN) {
    let splitAt = remaining.lastIndexOf("\n", TELEGRAM_MAX_MESSAGE_LEN);
    if (splitAt < TELEGRAM_MAX_MESSAGE_LEN / 2) {
      splitAt = TELEGRAM_MAX_MESSAGE_LEN;
      // Move the entire code point to the next chunk if it straddles the limit.
      if ((remaining.codePointAt(splitAt - 1) ?? 0) > 0xffff) {
        splitAt -= 1;
      }
    }
    const chunk = remaining.slice(0, splitAt);
    if (chunk.trim().length > 0) {
      chunks.push(chunk);
    }
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining.trim().length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

/** Live-progress messages are clamped well below Telegram's 4096 limit. */
export const LIVE_MESSAGE_MAX_CHARS = 3_500;

export interface SendChunkedOptions {
  /** Telegram allows roughly one message per second per chat; long reports otherwise 429. */
  spacingMs?: number;
  /** Additional attempts after a 429 `retry_after` backoff. */
  maxRetries?: number;
  /** Injectable for tests; never sleep for real in a unit test. */
  sleep?: (ms: number) => Promise<void>;
}

const sleepFor = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export async function sendChunked(
  replyFn: (chunk: string) => Promise<unknown>,
  text: string,
  options: SendChunkedOptions = {},
): Promise<void> {
  // Redact before splitting so a secret can never be split across two messages.
  const chunks = splitTelegramMessage(redactText(text));
  if (chunks.length === 0) return;
  const spacingMs = options.spacingMs ?? 350;
  const maxRetries = options.maxRetries ?? 2;
  const sleep = options.sleep ?? sleepFor;
  for (let index = 0; index < chunks.length; index++) {
    if (index > 0 && spacingMs > 0) await sleep(spacingMs);
    let attempt = 0;
    for (;;) {
      try {
        await replyFn(chunks[index]!);
        break;
      } catch (error) {
        const retryAfter = error instanceof GrammyError ? error.parameters.retry_after : undefined;
        if (retryAfter === undefined || attempt >= maxRetries) throw error;
        attempt += 1;
        // ±250ms of slack so a clock skew cannot make the retry early.
        await sleep(Math.max(1, retryAfter) * 1_000 + 250);
      }
    }
  }
}

/**
 * Mirror one Shared Main browser turn to the owner's Telegram chat. The id is derived
 * only from the prompt request id and the role, so replays after a restart are no-ops.
 */
export function enqueueControlUiTelegramMirror(
  queue: TelegramDeliveryQueue,
  requestId: string,
  ownerChatId: number,
  role: "input" | "output",
  text: string,
): void {
  const browserId = requestId.startsWith("web:") ? requestId.slice(4) : requestId;
  enqueueTelegramMessage(queue, `web:${browserId}:${role}`, ownerChatId, text);
}

export function enqueueTelegramMessage(
  queue: TelegramDeliveryQueue,
  id: string,
  chatId: number,
  text: string,
): void {
  const chunks = splitTelegramMessage(redactText(text));
  if (chunks.length === 0) return;
  queue.enqueueMessage(id, chatId, chunks);
}
