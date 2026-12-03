import { defineDoc } from "@earendil-works/pi-durable";

/**
 * Inter-session messaging (#128).
 *
 * A subagent has exactly one moment to speak to its caller today: when its run settles, and then
 * only through an 800-character clip. `subagent_steer` proved the mechanism already exists — a
 * message is a durable admission into the target's conversation — so this is the reverse direction
 * plus an address for it, one durable document, and the guardrails a pair of agents needs before it
 * is allowed to talk at all.
 */
export const MAX_MESSAGE_HOPS = 3;
export const MAX_MESSAGES_PER_SESSION = 20;
export const MAX_MESSAGE_TOKENS_PER_SESSION = 20_000;
/** One message is bounded, so "no longer clipped at 800 chars" cannot become "unbounded". */
export const MAX_MESSAGE_CHARS = 4_000;
/** No caller can block forever on a reply: 60 s is the ceiling, whatever it asks for. */
export const MAX_REPLY_WAIT_MS = 60_000;
/**
 * Guardrail 5 (#128 review P1-2): one turn must not be able to queue N runs into `main`.
 *
 * The count and token budgets above are *lifetime* limits, so they stop a chatty child eventually —
 * not a burst. Each send is admitted as a `followUp`, and on an idle target that *starts a run*, so a
 * single turn could otherwise wake twenty full owner-role turns in one go. Three per minute is above
 * any legitimate conversational cadence and far below a fire.
 */
export const MAX_MESSAGES_PER_WINDOW = 3;
export const MESSAGE_WINDOW_MS = 60_000;

export type SessionMessage = {
  /** `<from>:<seq>` — stable, so the delivery request id is idempotent across a replay. */
  id: string;
  from: string;
  to: string;
  body: string;
  /** 1 for a message a session sends on its own initiative; incremented per reply chain. */
  hops: number;
  createdAt: number;
  /** Set when the admission into the target's conversation was committed. */
  deliveredAt: number | null;
  readAt: number | null;
};

export const SessionMessagesDoc = defineDoc<{
  messages: Record<string, SessionMessage>;
  nextSeq: number;
}>({
  kind: "phoenix.session_messages",
  version: 1,
  scope: "session",
  initial: () => ({ messages: {}, nextSeq: 1 }),
  checkpointWhen: () => false,
});

/** ~4 characters per token: a budget estimate, not a tokenizer. Bounded by `MAX_MESSAGE_CHARS`. */
export function estimateMessageTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export type MessageGateInput = {
  body: string;
  /** Hops this message would carry. */
  hops: number;
  /** Messages the sender has already sent. */
  sent: number;
  /** Estimated tokens the sender has already spent on messages. */
  tokens: number;
  /** Messages the sender sent inside the last `MESSAGE_WINDOW_MS` (guardrail 5). */
  recent?: number | undefined;
};

export type MessageGateVerdict = { ok: true; tokens: number } | { ok: false; reason: string };

/**
 * Budget and loop guard for one send. Both are per *sender*, like `budgetTokens` is per session: a
 * chatty child cannot drain its own session budget by talking, and two agents cannot ping-pong
 * forever — each turn is individually legitimate, so the turn-level loop guard never sees it.
 */
export function checkMessageGate(input: MessageGateInput): MessageGateVerdict {
  const body = input.body.trim();
  if (body === "") return { ok: false, reason: "An empty message is not a message." };
  if (body.length > MAX_MESSAGE_CHARS) {
    return {
      ok: false,
      reason: `Message is ${String(body.length)} chars; the limit is ${String(MAX_MESSAGE_CHARS)}. Summarize, or write it to a file and send the path.`,
    };
  }
  if (input.hops > MAX_MESSAGE_HOPS) {
    return {
      ok: false,
      reason: `Hop limit reached (${String(input.hops)}/${String(MAX_MESSAGE_HOPS)}): this reply chain is a loop. Stop messaging and report instead.`,
    };
  }
  const tokens = estimateMessageTokens(body);
  if ((input.recent ?? 0) >= MAX_MESSAGES_PER_WINDOW) {
    return {
      ok: false,
      reason: `Too many messages in a minute (${String(input.recent ?? 0)}/${String(MAX_MESSAGES_PER_WINDOW)}). Batch what you have into one message, or finish the task.`,
    };
  }
  if (input.sent >= MAX_MESSAGES_PER_SESSION) {
    return {
      ok: false,
      reason: `Message budget exhausted (${String(input.sent)}/${String(MAX_MESSAGES_PER_SESSION)} sent). Report in your final answer instead.`,
    };
  }
  if (input.tokens + tokens > MAX_MESSAGE_TOKENS_PER_SESSION) {
    return {
      ok: false,
      reason: `Message token budget exhausted (${String(input.tokens)}+${String(tokens)}/${String(MAX_MESSAGE_TOKENS_PER_SESSION)}). Report in your final answer instead.`,
    };
  }
  return { ok: true, tokens };
}

/** `undefined` means "do not wait"; anything else is clamped to the 60 s ceiling. */
export function capReplyWait(replyWithinMs: number | undefined): number {
  if (replyWithinMs === undefined) return 0;
  if (!Number.isFinite(replyWithinMs) || replyWithinMs <= 0) return 0;
  return Math.min(Math.floor(replyWithinMs), MAX_REPLY_WAIT_MS);
}

/**
 * Address resolution: `parent`, `main`, or a sibling session key.
 *
 * Siblings only (#128 review P2-5): before this, *any* known key was addressable, including
 * `agent:main:worker` — the warm worker, which later unrelated owner tasks inherit — and `chat-*`
 * conversations owned by a browser. A child that can plant text in either can put its words in front
 * of a future task it was never allowed to talk to. Parent, children of the same parent, and `main`.
 */
export function resolveMessageTarget(
  raw: string,
  sender: { key: string; parentKey: string | null },
  known: ReadonlyMap<string, { parentKey: string | null; kind: string }>,
  mainKey: string,
): { ok: true; key: string } | { ok: false; reason: string } {
  const target = raw.trim();
  if (target === "parent") {
    const parent = sender.parentKey ?? mainKey;
    return { ok: true, key: parent };
  }
  if (target === "main" || target === "owner") return { ok: true, key: mainKey };
  if (!known.has(target)) {
    return {
      ok: false,
      reason: `Unknown session "${target}". Use "parent", "main", or a sibling key from phoenix_sessions.`,
    };
  }
  if (target === sender.key) return { ok: false, reason: "A session cannot message itself." };
  // A sibling shares this session's parent. `main` is addressed by name above, so this only has to
  // exclude conversations the sender has no business in: the warm worker, browser chats, strangers.
  const record = known.get(target);
  const targetParent = record?.parentKey ?? null;
  if (target !== mainKey && targetParent !== sender.parentKey) {
    return {
      ok: false,
      reason: `"${target}" is not a sibling of this session. Message "parent", "main", or a key with the same parent.`,
    };
  }
  // A `worker` conversation is reused by later, unrelated tasks and a `chat` belongs to the owner's
  // browser: text planted in either reaches a task the sender was never allowed to talk to.
  if (target !== mainKey && record !== undefined && record.kind !== "task") {
    return {
      ok: false,
      reason: `"${target}" is a ${record.kind} conversation, not a sibling task. Message "parent", "main", or a sibling task.`,
    };
  }
  return { ok: true, key: target };
}

/** Unread messages addressed to `key`, oldest first; `since` includes already-read ones after it. */
export function inboxMessages(
  messages: Record<string, SessionMessage>,
  key: string,
  since?: number,
): SessionMessage[] {
  return Object.values(messages)
    .filter((message) => message.to === key)
    .filter((message) =>
      since === undefined ? message.readAt === null : message.createdAt >= since,
    )
    .toSorted((a, b) => a.createdAt - b.createdAt);
}

/** Messages `key` sent at or after `sinceMs` — the burst window of guardrail 5. */
export function sentSince(
  messages: Record<string, SessionMessage>,
  key: string,
  sinceMs: number,
): number {
  return Object.values(messages).filter(
    (message) => message.from === key && message.createdAt >= sinceMs,
  ).length;
}

/**
 * Hops a message from `key` would carry: one more than the **furthest** message it received, not one
 * more than the newest.
 *
 * Taking the newest (#128 review P2-1) let any fresh inbound reset the counter: after a hop-3 message,
 * one new hop-1 message made the next send hop 2 again, and the intended workflow — the parent
 * answering the child constantly — reset it on its own. The bound has to be monotone in the chain it
 * came from, so it is the maximum.
 */
export function hopCountFor(messages: Record<string, SessionMessage>, key: string): number {
  let furthest = 0;
  for (const message of Object.values(messages)) {
    if (message.to !== key) continue;
    if (message.hops > furthest) furthest = message.hops;
  }
  return furthest + 1;
}
