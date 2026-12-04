import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId } from "@earendil-works/pi-durable";
import {
  markUntrusted,
  neutralizeOriginMarkers,
  MAIN_SESSION_KEY,
  withOriginMarker,
  type MessageOrigin,
} from "@pi-phoenix/core";

import { originEntry } from "../control-ui/provenance.ts";
import type { SessionManager } from "../sessions.ts";

import {
  capReplyWait,
  checkMessageGate,
  estimateMessageTokens,
  hopCountFor,
  inboxMessages,
  MAX_MESSAGE_HOPS,
  MESSAGE_WINDOW_MS,
  resolveMessageTarget,
  sentSince,
  type SessionMessage,
  SessionMessagesDoc,
} from "./message-policy.ts";
import type { SessionIo, SessionSendResult } from "./types.ts";

export async function sendMessageImpl(
  manager: SessionManager,
  input: {
    fromConversationId: ConversationId;
    to: string;
    body: string;
    replyWithinMs?: number | undefined;
  },
  io?: SessionIo,
): Promise<SessionSendResult> {
  const commit = io?.commit ?? ((change) => manager.harness.commit(change, BACKGROUND_CONTEXT));
  const snapshotMessages =
    io?.snapshotMessages ??
    (async () => manager.harness.snapshot(SessionMessagesDoc, BACKGROUND_CONTEXT));
  const readSessions = io?.snapshotSessions ?? (async () => manager.readAll());
  const fromKey = await manager.sessionKeyForConversation(input.fromConversationId, io);
  if (fromKey === null) {
    return {
      ok: false,
      error: "This conversation is not a registered session, so it has no address to send from.",
    };
  }
  const sessions = await readSessions();
  const sender = sessions[fromKey];
  if (sender === undefined) return { ok: false, error: `Unknown session "${fromKey}".` };
  const target = resolveMessageTarget(
    input.to,
    { key: sender.key, parentKey: sender.parentKey },
    new Map(
      Object.values(sessions).map((record) => [
        record.key,
        { parentKey: record.parentKey, kind: record.kind },
      ]),
    ),
    MAIN_SESSION_KEY,
  );
  if (!target.ok) return { ok: false, error: target.reason };
  const targetRecord = sessions[target.key];
  const conversation =
    targetRecord === undefined
      ? undefined
      : await manager.harness.conversation(targetRecord.conversationId, BACKGROUND_CONTEXT);
  if (conversation === undefined) {
    return {
      ok: false,
      error: `Session "${target.key}" has no conversation to admit a message into.`,
    };
  }

  const sentAt = manager.clock();
  // Two text-level defences (#128 review P1-1, P1-3), both applied to the **body** before it is
  // admitted: a marker inside the body is defanged so it cannot forge a second provenance claim,
  // and the body is fenced as untrusted data — otherwise `curl hostile-page` → `session_send` was
  // a one-hop way to launder fenced content into `main` unfenced.
  const body = markUntrusted(neutralizeOriginMarkers(input.body.trim()), {
    tool: "session_send",
  });
  const outcome = await commit(async (tx) => {
    const doc = await tx.doc(SessionMessagesDoc);
    const own = Object.values(doc.messages).filter((message) => message.from === fromKey);
    const hops = hopCountFor(doc.messages, fromKey);
    const gate = checkMessageGate({
      body: input.body,
      hops,
      sent: own.length,
      tokens: own.reduce((sum, message) => sum + estimateMessageTokens(message.body), 0),
      recent: sentSince(doc.messages, fromKey, sentAt - MESSAGE_WINDOW_MS),
    });
    if (!gate.ok) return { ok: false as const, error: gate.reason };
    const seq = doc.nextSeq;
    const id = `${fromKey}:${String(seq)}`;
    const origin: MessageOrigin = { source: "subagent", sessionKey: fromKey };
    // `deliveredAt` means "an admission was placed" (#128 review P2-2). Read the request id first —
    // reads are legal before a commit's first write — so a silent dedupe is recorded as *not*
    // delivered rather than as delivered. It cannot normally happen: the sequence comes from the
    // same commit, so a retry always allocates a new id.
    const duplicate = await tx.submissionByRequest(
      (targetRecord?.conversationId ?? 0) as ConversationId,
      `msg:${id}`,
    );
    if (duplicate === undefined) {
      await conversation.admit(tx, {
        type: "input",
        content: withOriginMarker(
          `✉️ Message from ${fromKey} (hop ${String(hops)}/${String(MAX_MESSAGE_HOPS)}):\n${body}`,
          origin,
        ),
        requestId: `msg:${id}`,
        entry: originEntry(origin),
        whenBusy: "followUp",
      });
    }
    doc.messages[id] = {
      id,
      from: fromKey,
      to: target.key,
      body: input.body.trim(),
      hops,
      createdAt: sentAt,
      deliveredAt: duplicate === undefined ? sentAt : null,
      readAt: null,
    };
    doc.nextSeq = seq + 1;
    return { ok: true as const, id, hops };
  });
  if (!outcome.ok) {
    manager.auditSession("message-blocked", `Refused a message from ${fromKey}: ${outcome.error}`, {
      from: fromKey,
      to: target.key,
    });
    return { ok: false, error: outcome.error };
  }

  const waitMs = capReplyWait(input.replyWithinMs);
  const reply =
    waitMs === 0 ? null : await manager.waitForReply(outcome.id, waitMs, snapshotMessages);
  manager.auditSession("message", `${fromKey} → ${target.key} (hop ${String(outcome.hops)})`, {
    from: fromKey,
    to: target.key,
    id: outcome.id,
    hops: outcome.hops,
  });
  return { ok: true, id: outcome.id, to: target.key, hops: outcome.hops, reply };
}

export async function waitForReplyImpl(
  manager: SessionManager,
  messageId: string,
  waitMs: number,
  snapshotMessages: SessionIo["snapshotMessages"],
): Promise<string | null> {
  const deadline = Date.now() + waitMs;
  const original = await snapshotMessages();
  const sent = original?.messages[messageId];
  if (sent === undefined) return null;
  for (;;) {
    const doc = await snapshotMessages();
    const reply = Object.values(doc?.messages ?? {}).find(
      (message) =>
        message.from === sent.to && message.to === sent.from && message.createdAt >= sent.createdAt,
    );
    if (reply !== undefined) return reply.body;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

export async function readInboxImpl(
  manager: SessionManager,
  input: {
    conversationId: ConversationId;
    since?: number | undefined;
    markRead?: boolean | undefined;
  },
  io?: SessionIo,
): Promise<{ key: string | null; messages: SessionMessage[] }> {
  const key = await manager.sessionKeyForConversation(input.conversationId, io);
  if (key === null) return { key: null, messages: [] };
  const commit = io?.commit ?? ((change) => manager.harness.commit(change, BACKGROUND_CONTEXT));
  const snapshotMessages =
    io?.snapshotMessages ??
    (async () => manager.harness.snapshot(SessionMessagesDoc, BACKGROUND_CONTEXT));
  const doc = await snapshotMessages();
  const messages = inboxMessages(doc?.messages ?? {}, key, input.since);
  if (input.markRead !== false && messages.length > 0) {
    await commit(async (tx) => {
      const current = await tx.doc(SessionMessagesDoc);
      const now = manager.clock();
      for (const message of messages) {
        const stored = current.messages[message.id];
        if (stored !== undefined && stored.readAt === null) stored.readAt = now;
      }
    });
  }
  return { key, messages };
}
