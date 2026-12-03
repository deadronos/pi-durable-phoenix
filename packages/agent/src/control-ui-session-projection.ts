import { type LiveState, type UsageState } from "@earendil-works/pi-durable";
import {
  type ControlUiSession,
  isActiveSessionState,
  type SessionRecord,
  sessionIsContinuable,
  sessionIsWedged,
  redactAndClamp,
  type ControlUiSessionSnapshot,
  MAIN_SESSION_KEY,
} from "@pi-phoenix/core";
import { usageTotals } from "./sessions.ts";
import { publicSessionKey } from "./control-ui-session-keys.ts";

const TEXT_LIMIT = 4_096;
const safeText = (text: string): string => redactAndClamp(text, TEXT_LIMIT);
const safeLabel = (text: string): string => redactAndClamp(text, 256);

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

export function buildSnapshot(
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
