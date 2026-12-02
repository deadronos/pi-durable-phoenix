import type { PhoenixRuntime } from "../runtime.ts";
import type { SessionManager } from "../sessions.ts";
import type { PhoenixSessionsApi } from "../tools/sessions.ts";

/**
 * The session surface: rows annotated with `liveRun`, the supervisor policy, and one delegator per
 * manager call. Extracted verbatim from the factory's returned object (#122 criterion 3) — the
 * hop through `sessionsProxy` is the one the #130 re-review found, so it stays visible here.
 */
export function createSessionsApi(
  sessionManager: SessionManager,
  sessionsProxy: PhoenixSessionsApi,
): Pick<
  PhoenixRuntime,
  | "sessions"
  | "supervisorConfig"
  | "createChatSession"
  | "spawnSubagent"
  | "spawnWarmSubagent"
  | "leaseStatus"
  | "breakLease"
  | "steerSession"
  | "continueSession"
  | "sessionTools"
  | "closeSession"
  | "pruneSessions"
  | "sendSessionMessage"
  | "readSessionInbox"
  | "supervisorTick"
  | "sweepOrphanedSessions"
  | "reclaimSession"
  | "noteSessionActivity"
> {
  return {
    async sessions() {
      // `liveRun` is the evidence the record cannot carry on its own (#126): a session whose stream
      // is live is working even though no hook has fired for minutes.
      const [records, live] = await Promise.all([
        sessionManager.list(),
        sessionManager.liveSessions(),
      ]);
      return records.map((record) => ({ ...record, liveRun: live.has(record.key) }));
    },

    supervisorConfig() {
      return sessionManager.supervisorSettings();
    },

    createChatSession(input) {
      return sessionManager.createChat(input);
    },

    spawnSubagent(input) {
      return sessionManager.spawn(input);
    },

    spawnWarmSubagent(input) {
      return sessionManager.spawnWarm(input);
    },

    leaseStatus() {
      return sessionManager.leaseStatus();
    },

    breakLease(reason) {
      return sessionManager.breakLease(reason);
    },

    steerSession(key, message, fromConversationId) {
      return sessionManager.steer(key, message, fromConversationId);
    },

    continueSession(key) {
      return sessionManager.continueSession(key);
    },

    /**
     * The object handed to the session tools. Exposed because the tools reach the manager through
     * this proxy: a test that calls `steerSession` directly skips the hop where the caller's
     * conversation id was dropped, which is exactly the bug the #130 re-review found.
     */
    sessionTools: sessionsProxy,

    closeSession(key, closeOptions, closeHooks) {
      return sessionManager.close(key, closeOptions, closeHooks);
    },

    pruneSessions(pruneOptions) {
      return sessionManager.pruneSessions(pruneOptions);
    },

    sendSessionMessage(input) {
      return sessionManager.sendMessage(input);
    },

    readSessionInbox(input) {
      return sessionManager.readInbox(input);
    },

    supervisorTick(nowMs) {
      return sessionManager.supervisorTick(nowMs);
    },

    sweepOrphanedSessions() {
      return sessionManager.sweepOrphanedSessions();
    },

    reclaimSession(key, nowMs, reason) {
      return sessionManager.reclaimSession(key, nowMs, reason);
    },

    noteSessionActivity(conversationId, delta) {
      return sessionManager.noteActivity(conversationId, delta ?? 0);
    },
  };
}
