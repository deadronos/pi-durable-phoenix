import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type Conversation,
  type ConversationId,
  type ConversationView,
  type EntryRecord,
  type Harness,
  AgentDoc,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
  UsageDoc,
  type UsageState,
} from "@earendil-works/pi-durable";
import {
  CONTROL_UI_TRANSCRIPT_LIMIT,
  type ControlUiCapabilities,
  type ControlUiSessionEvent,
  type ControlUiSessionSnapshot,
  type ControlUiTranscriptPage,
  type ControlUiTranscriptRequest,
  isControlUiSessionKey,
  type SessionRecord,
  SessionsDoc,
} from "@pi-phoenix/core";
import { ApprovalsDoc, type PendingApproval } from "./approvals.ts";
import type { SessionManager } from "./sessions.ts";
import { findPublicSession, publicSessionKey } from "./control-ui-session-keys.ts";
import { buildSnapshot } from "./control-ui-session-projection.ts";
import { conversationApprovals, projectControlUiLive } from "./control-ui-live.ts";
import { readTranscript, transcriptPage, TRANSCRIPT_CONTEXT } from "./control-ui-transcript.ts";

export { findPublicSession } from "./control-ui-session-keys.ts";
export { projectControlUiSessions } from "./control-ui-session-projection.ts";
export { projectControlUiLive, conversationApprovals } from "./control-ui-live.ts";
export { readTranscript } from "./control-ui-transcript.ts";

type ControlUiEvent =
  | { type: "snapshot"; data: ControlUiSessionSnapshot }
  | { type: "session"; data: ControlUiSessionEvent }
  | { type: "transcript"; data: ControlUiTranscriptPage };

export type ControlUiEventSink = { emit(event: ControlUiEvent): void; end(): void };

export function createControlUiProjection(harness: Harness, sessions: SessionManager) {
  async function conversationFor(key: string) {
    if (!isControlUiSessionKey(key)) return undefined;
    const record = findPublicSession(await sessions.list(), key);
    if (record === undefined) return undefined;
    return harness.conversation(record.conversationId, BACKGROUND_CONTEXT);
  }

  return {
    controlUiCapabilities(): ControlUiCapabilities {
      return {
        sessionsRead: true,
        transcriptRead: true,
        events: true,
        prompts: true,
        steer: true,
        cancel: true,
        compact: true,
        approvals: true,
      };
    },

    async controlUiSnapshot(): Promise<ControlUiSessionSnapshot> {
      const [records, usage, live, agent, liveKeys] = await Promise.all([
        sessions.list(),
        harness.snapshot(UsageDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT),
        harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT),
        harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT),
        sessions.liveSessions(),
      ]);
      return buildSnapshot(records, { usage, live, model: agent?.model }, liveKeys);
    },

    async controlUiSessionConversationId(key: string): Promise<ConversationId | undefined> {
      return (await conversationFor(key))?.id;
    },

    async controlUiTranscript(
      key: string,
      request?: ControlUiTranscriptRequest,
    ): Promise<ControlUiTranscriptPage | undefined> {
      const conversation = await conversationFor(key);
      return conversation === undefined ? undefined : readTranscript(conversation, request);
    },

    async controlUiObserve(
      key: string | undefined,
      sink: ControlUiEventSink,
    ): Promise<(() => void) | undefined> {
      const selected = key === undefined ? undefined : await conversationFor(key);
      if (key !== undefined && selected === undefined) return undefined;
      const cleanups: (() => void)[] = [];
      let active = true;
      let ready = false;
      let queued: NodeJS.Immediate | undefined;
      let main: ConversationView | undefined;
      let selection: ConversationView | undefined;
      let records: readonly SessionRecord[] = [];
      let pendingApprovals: readonly PendingApproval[] = [];
      const frames = new Map<string, string>();
      let previousEntries: readonly EntryRecord[] | undefined;
      const detach = () => {
        active = false;
        if (queued !== undefined) clearImmediate(queued);
        for (const cleanup of cleanups.splice(0)) cleanup();
      };
      const end = () => {
        if (!active) return;
        detach();
        sink.end();
      };
      const emit = (event: ControlUiEvent) => {
        const data = JSON.stringify(event.data);
        if (frames.get(event.type) === data) return;
        frames.set(event.type, data);
        sink.emit(event);
      };
      let flushing = false;
      let dirty = false;
      const flush = async () => {
        if (
          key !== undefined &&
          !records.some(
            (record) =>
              publicSessionKey(record.key) === key && record.conversationId === selected?.id,
          )
        ) {
          end();
          return;
        }
        emit({
          type: "snapshot",
          data: buildSnapshot(
            records,
            {
              usage: main?.docs["pi.usage"] as UsageState | undefined,
              live: main?.docs["pi.live"] as LiveState | undefined,
              model: (main?.docs["pi.agent"] as { model?: SessionRecord["model"] } | undefined)
                ?.model,
            },
            await sessions.liveSessions(),
          ),
        });
        if (key === undefined || selection === undefined) return;
        const view = selection;
        if (!active || view !== selection) return;
        const live = view.docs["pi.live"] as LiveState | undefined;
        // Already observed, not polled per tick: an approval that arrives while this stream is
        // open re-schedules a flush through the document observer below.
        const approvals = conversationApprovals(live, pendingApprovals);
        emit({
          type: "session",
          data: {
            key,
            live: projectControlUiLive(
              live,
              new Set(approvals.map(({ taskId }) => taskId)),
              approvals,
            ),
          },
        });
        if (view.entries !== previousEntries) {
          previousEntries = view.entries;
          emit({
            type: "transcript",
            data: transcriptPage(
              view.entries,
              CONTROL_UI_TRANSCRIPT_LIMIT,
              view.before !== undefined,
            ),
          });
        }
      };
      const schedule = () => {
        dirty = true;
        if (active && ready && !flushing && queued === undefined) {
          queued = setImmediate(() => {
            queued = undefined;
            flushing = true;
            dirty = false;
            void flush()
              .catch(end)
              .finally(() => {
                flushing = false;
                if (dirty) schedule();
              });
          });
        }
      };
      const keep = (cleanup: () => void) => {
        if (active) cleanups.push(cleanup);
        else cleanup();
      };
      // The upstream observer callbacks record only the latest value. Projection and network work
      // run outside the harness commit callback, after the initial values are in place.
      async function observeView(
        id: Conversation["id"],
        onValue: (value: ConversationView) => void,
        size: number,
      ) {
        let advanced = false;
        const observation = await harness.observeConversation(
          id,
          {
            advance: (call) => {
              if (call.kind !== "value" || !active) return;
              advanced = true;
              onValue(call.value);
              schedule();
            },
            end,
          },
          BACKGROUND_CONTEXT,
          { min: size, max: size },
        );
        keep(observation.detach);
        if (!advanced && active) onValue(observation.value);
      }
      try {
        let sessionsAdvanced = false;
        const setSessions = (value: { sessions: Record<string, SessionRecord> } | undefined) => {
          records = Object.values(value?.sessions ?? {}).toSorted(
            (a, b) => b.updatedAt - a.updatedAt,
          );
        };
        const sessionsWatch = await harness.observeDoc(
          SessionsDoc,
          {
            advance: (call) => {
              if (call.kind !== "value" || !active) return;
              sessionsAdvanced = true;
              setSessions(call.value);
              schedule();
            },
            end,
          },
          BACKGROUND_CONTEXT,
        );
        if (sessionsWatch !== undefined) keep(sessionsWatch.detach);
        if (!sessionsAdvanced && active) setSessions(sessionsWatch?.value);

        let approvalsAdvanced = false;
        const setApprovals = (value: { pending: Record<string, PendingApproval> } | undefined) => {
          pendingApprovals = Object.values(value?.pending ?? {});
        };
        const approvalsWatch = await harness.observeDoc(
          ApprovalsDoc,
          {
            advance: (call) => {
              if (call.kind !== "value" || !active) return;
              approvalsAdvanced = true;
              setApprovals(call.value);
              schedule();
            },
            end,
          },
          BACKGROUND_CONTEXT,
        );
        if (approvalsWatch !== undefined) keep(approvalsWatch.detach);
        if (!approvalsAdvanced && active) setApprovals(approvalsWatch?.value);

        const selectionSize = CONTROL_UI_TRANSCRIPT_LIMIT + TRANSCRIPT_CONTEXT;
        await observeView(
          ROOT_CONVERSATION_ID,
          (value) => {
            main = value;
            if (selected?.id === ROOT_CONVERSATION_ID) selection = value;
          },
          selected?.id === ROOT_CONVERSATION_ID ? selectionSize : 1,
        );
        if (selected !== undefined && selected.id !== ROOT_CONVERSATION_ID) {
          await observeView(
            selected.id,
            (value) => {
              selection = value;
            },
            selectionSize,
          );
        }
        if (
          !active ||
          (key !== undefined &&
            !records.some(
              (record) =>
                publicSessionKey(record.key) === key && record.conversationId === selected?.id,
            ))
        ) {
          detach();
          return undefined;
        }
        ready = true;
        schedule();
        return detach;
      } catch (error) {
        detach();
        throw error;
      }
    },
  };
}
