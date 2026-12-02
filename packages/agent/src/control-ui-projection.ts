import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AgentDoc,
  CompactionEntry,
  type Conversation,
  type ConversationId,
  type ConversationView,
  type EntryId,
  type EntryRecord,
  type Harness,
  LiveDoc,
  type LiveState,
  ResetEntry,
  ROOT_CONVERSATION_ID,
  type TaskId,
  UsageDoc,
  type UsageState,
} from "@earendil-works/pi-durable";
import {
  CONTROL_UI_TRANSCRIPT_LIMIT,
  type ControlUiCapabilities,
  type ControlUiLive,
  type ControlUiPendingApproval,
  type ControlUiSession,
  type ControlUiSessionEvent,
  type ControlUiSessionSnapshot,
  type ControlUiTranscriptEntry,
  type ControlUiTranscriptPage,
  type ControlUiTranscriptRequest,
  isActiveSessionState,
  isControlUiSessionKey,
  MAIN_SESSION_KEY,
  normalizeControlUiTranscriptRequest,
  redactAndClamp,
  redactText,
  type SessionRecord,
  SessionsDoc,
  sessionIsContinuable,
  sessionIsWedged,
  textOf,
  stripOriginMarker,
} from "@pi-phoenix/core";
import { ApprovalsDoc, type PendingApproval } from "./approvals.ts";
import { type SessionManager, usageTotals } from "./sessions.ts";
import { sourceOf } from "./control-ui-provenance.ts";

const TEXT_LIMIT = 4_096;
const LIVE_TOOL_LIMIT = 20;
// A second bounded window supplies provenance for replies whose prompt is just outside the page.
const TRANSCRIPT_CONTEXT = CONTROL_UI_TRANSCRIPT_LIMIT;
type Source = ControlUiTranscriptEntry["source"];

const safeText = (text: string): string => redactAndClamp(text, TEXT_LIMIT);
const safeLabel = (text: string): string => redactAndClamp(text, 256);

const SESSION_ALIAS = /^agent:main:session-[a-f0-9]{32}$/;

function publicSessionKey(key: string): string {
  if (isControlUiSessionKey(key) && !SESSION_ALIAS.test(key) && redactText(key) === key) {
    return key;
  }
  // Reserve the alias format so a persisted key cannot shadow another session's alias.
  return `agent:main:session-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

/**
 * Resolve a public key back to its stored row: the Control UI never sees a key that is unsafe to
 * route, so writes must accept the same alias the read projection served (#112).
 */
export function findPublicSession(
  records: readonly SessionRecord[],
  key: string,
): SessionRecord | undefined {
  return records.find((record) => publicSessionKey(record.key) === key);
}

/**
 * `wedged` comes from the supervisor's own predicate (#126 review P2): a projection-local 15-minute
 * constant could disagree with the configured T2, and it ignored `kind` — so a `steer` (which sets any
 * row `running`) left `main` permanently "wedged" on the surface that has to be trustworthy. `live`
 * carries the sessions with a run in progress, which a record cannot know on its own.
 */
export function projectControlUiSessions(
  records: readonly SessionRecord[],
  now: number = Date.now(),
  live: ReadonlySet<string> = new Set<string>(),
): ControlUiSession[] {
  return records.map((record) => ({
    key: publicSessionKey(record.key),
    parentKey: record.parentKey === null ? null : publicSessionKey(record.parentKey),
    kind: record.kind,
    state: record.state,
    phase: isActiveSessionState(record.state) ? (record.phase ?? null) : null,
    title: safeLabel(record.title),
    model:
      record.model === null
        ? null
        : {
            provider: safeLabel(record.model.provider),
            modelId: safeLabel(record.model.modelId),
          },
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastSummary: record.lastSummary === null ? null : safeText(record.lastSummary),
    lastError: record.lastError === null ? null : safeText(record.lastError),
    lastCompactedAt: record.lastCompactedAt ?? null,
    usedTokens: record.usedTokens,
    costUsd: record.costUsd,
    costKnown: record.costKnown,
    turns: record.turns,
    budgetTokens: record.budgetTokens,
    usdBudget: record.usdBudget,
    maxTurns: record.maxTurns,
    lastActivityAt: record.lastActivityAt ?? record.updatedAt,
    inFlightTools: record.inFlightTools ?? 0,
    nudges: record.nudges ?? 0,
    wedged: sessionIsWedged({ ...record, liveRun: live.has(record.key) }, now),
    continuable: sessionIsContinuable(record),
    ...(record.restartRecovery !== undefined && record.restartRecovery.taskId === record.taskId
      ? {
          restartedAt: record.restartRecovery.at,
          uncertainTools: record.restartRecovery.uncertainTools.map(safeLabel),
        }
      : {}),
  }));
}

/** Entries arrive in increasing ID order. Keep any unmapped bookkeeping out of the projection. */
function transcriptPage(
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

async function readTranscript(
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

export function projectControlUiLive(
  live: LiveState | undefined,
  approvalTasks: ReadonlySet<TaskId>,
  pending: readonly ControlUiPendingApproval[] = [],
): ControlUiLive {
  const slots = [...(live?.tools ?? []), ...(live?.nestedTools ?? [])];
  const retry = live?.generation?.retry ?? live?.compactions?.find((item) => item.retry)?.retry;
  const error =
    retry?.error ??
    live?.runFailure?.detail ??
    live?.runFailure?.reason ??
    live?.compactionFailure?.error;
  let status: ControlUiLive["status"] = "idle";
  if ((live?.compactions?.length ?? 0) > 0) status = "compacting";
  else if (
    slots.some(
      (slot) =>
        slot.status === "sleeping" && slot.taskId !== undefined && approvalTasks.has(slot.taskId),
    )
  )
    status = "approval";
  else if (retry !== undefined) status = "retrying";
  else if (
    slots.some((slot) => slot.status === "sleeping" || slot.status === "waiting") ||
    live?.generation?.deferred !== undefined ||
    live?.run?.afterRun !== undefined ||
    live?.run?.yield !== undefined
  )
    status = "waiting";
  else if (live?.run !== undefined) status = "running";

  return {
    status,
    ...(live?.run !== undefined ? { turn: live.run.turns + 1 } : {}),
    ...(live?.generation !== undefined ? { attempt: live.generation.attempt } : {}),
    ...(retry !== undefined ? { retryAt: retry.at } : {}),
    ...(error !== undefined ? { error: safeText(error) } : {}),
    ...(pending.length === 0
      ? {}
      : {
          approvals: pending.slice(0, 5).map((item) => ({
            requestId: safeLabel(item.requestId),
            toolName: safeLabel(item.toolName),
            summary: safeText(item.summary),
          })),
        }),
    tools: slots.slice(0, LIVE_TOOL_LIMIT).map((slot) => ({
      name: safeLabel(slot.name),
      status: slot.status,
      ...(slot.droppedLines !== undefined ? { droppedLines: slot.droppedLines } : {}),
    })),
  };
}

/**
 * `ApprovalsDoc` is one session-scoped document holding every conversation's pending approvals.
 * The Control UI shows one conversation, so project only approvals whose tool task appears in
 * that conversation's live state (#112): another session's approval must not be actionable here.
 */
export function conversationApprovals(
  live: LiveState | undefined,
  pending: readonly PendingApproval[],
): PendingApproval[] {
  const tasks = new Set<TaskId>();
  for (const slot of [...(live?.tools ?? []), ...(live?.nestedTools ?? [])]) {
    if (slot.taskId !== undefined) tasks.add(slot.taskId);
  }
  return pending.filter((approval) => tasks.has(approval.taskId));
}

type ControlUiEvent =
  | { type: "snapshot"; data: ControlUiSessionSnapshot }
  | { type: "session"; data: ControlUiSessionEvent }
  | { type: "transcript"; data: ControlUiTranscriptPage };

export type ControlUiEventSink = {
  emit(event: ControlUiEvent): void;
  end(): void;
};

function buildSnapshot(
  records: readonly SessionRecord[],
  main: { usage?: UsageState; live?: LiveState; model?: SessionRecord["model"] },
  liveSessions: ReadonlySet<string> = new Set<string>(),
): ControlUiSessionSnapshot {
  const result = projectControlUiSessions(records, Date.now(), liveSessions);
  const row = result.find((record) => record.key === MAIN_SESSION_KEY);
  if (row !== undefined) {
    if (main.model !== undefined) {
      row.model =
        main.model === null
          ? null
          : {
              provider: safeLabel(main.model.provider),
              modelId: safeLabel(main.model.modelId),
            };
    }
    if (main.live?.run !== undefined || (main.live?.compactions?.length ?? 0) > 0) {
      row.state = main.live?.tools?.some(
        (tool) => tool.status === "sleeping" || tool.status === "waiting",
      )
        ? "waiting"
        : "running";
    }
    if (main.usage !== undefined) {
      const usage = usageTotals(main.usage);
      row.usedTokens = usage.tokens;
      row.costUsd = usage.costUsd;
      row.costKnown = usage.costKnown;
    }
  }
  return { sessions: result };
}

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
