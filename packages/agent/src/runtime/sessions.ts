import { join } from "node:path";
import { type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { AgentConfig, PhoenixBehaviorConfig, PhoenixConfigStore } from "@pi-phoenix/core";
import type { PhoenixRuntime } from "../runtime.ts";
import { type createSubagentTask, SessionManager } from "../sessions.ts";
import { DEFAULT_SESSION_RETENTION } from "../sessions/state.ts";
import type { buildPhoenixRegistry } from "../tools/index.ts";
import type { PhoenixSessionsApi } from "../tools/sessions.ts";

/**
 * Lazily bound proxy handed to session tools before `SessionManager` exists.
 */
export function createSessionsProxy(
  getSessionManager: () => SessionManager | undefined,
): PhoenixSessionsApi {
  return {
    list: async () => {
      const manager = getSessionManager();
      return manager === undefined ? [] : manager.list();
    },
    spawn: async (input) => {
      const manager = getSessionManager();
      if (manager === undefined) throw new Error("Sessions are not ready yet.");
      return manager.spawn(input);
    },
    spawnWarm: async (input) => {
      const manager = getSessionManager();
      if (manager === undefined) throw new Error("Sessions are not ready yet.");
      return manager.spawnWarm(input);
    },
    breakLease: async (reason) => {
      const manager = getSessionManager();
      return manager === undefined ? { released: null } : manager.breakLease(reason);
    },
    leaseStatus: async () => {
      const manager = getSessionManager();
      return manager === undefined ? { holder: null, expiresAt: 0 } : manager.leaseStatus();
    },
    pruneSessions: async (pruneOptions) => {
      const manager = getSessionManager();
      return manager === undefined
        ? { plan: { archive: [], delete: [], protected: [] }, applied: false }
        : manager.pruneSessions(pruneOptions);
    },
    // The caller's conversation must survive this hop: dropping it made every steer look like an
    // owner turn, which is the forgery the #128 review found (#130 re-review).
    steer: async (key, message, fromConversationId) => {
      const manager = getSessionManager();
      return manager === undefined
        ? { ok: false, error: "Sessions are not ready yet." }
        : manager.steer(key, message, fromConversationId);
    },
    continue: async (key) => {
      const manager = getSessionManager();
      return manager === undefined
        ? { ok: false, error: "Sessions are not ready yet." }
        : manager.continueSession(key);
    },
    sendMessage: async (input, io) => {
      const manager = getSessionManager();
      return manager === undefined
        ? { ok: false, error: "Sessions are not ready yet." }
        : manager.sendMessage(input, io);
    },
    readInbox: async (input, io) => {
      const manager = getSessionManager();
      return manager === undefined ? { key: null, messages: [] } : manager.readInbox(input, io);
    },
    close: async (key, closeOptions) => {
      const manager = getSessionManager();
      return manager === undefined
        ? { ok: false, error: "Sessions are not ready yet." }
        : manager.close(key, closeOptions);
    },
  };
}

/**
 * Constructs the runtime's `SessionManager` with config-backed supervisor and retention policies.
 */
export function createRuntimeSessionManager(deps: {
  harness: Harness;
  registry: ReturnType<typeof buildPhoenixRegistry>;
  subagentTask: ReturnType<typeof createSubagentTask>;
  initialBehavior: PhoenixBehaviorConfig;
  config: AgentConfig;
  configStore: PhoenixConfigStore;
  now?: (() => number) | undefined;
  defaultBudgetTokens?: number | null | undefined;
  defaultUsdBudget?: number | null | undefined;
}): SessionManager {
  const { harness, registry, subagentTask, initialBehavior, config, configStore } = deps;
  return new SessionManager({
    harness,
    registry,
    subagentTask,
    defaultPersona: initialBehavior.personas.defaultPersona,
    ownerUserId: config.allowedTelegramUserId,
    defaultModel: {
      provider: initialBehavior.model.provider,
      modelId: initialBehavior.model.modelId,
    },
    stagingDir: config.stagingDir,
    ...(deps.now === undefined ? {} : { now: deps.now }),
    supervisor: () => configStore.get().sessions?.supervisor,
    defaultBudgetTokens: deps.defaultBudgetTokens ?? null,
    defaultUsdBudget: deps.defaultUsdBudget ?? null,
    auditPath: join(config.dataDir, "deploy-history.jsonl"),
    // #158: per-session checkouts, rooted in the writable workspace and outside the clone so a
    // worktree never shows up in the shared checkout's `git status`.
    ...(config.workspaceDir === undefined
      ? {}
      : {
          worktrees: {
            rootDir: join(config.workspaceDir, "worktrees"),
            workspaceDir: config.workspaceDir,
          },
        }),
    retention: () => {
      const retention = configStore.get().sessions?.retention;
      if (retention === undefined) return DEFAULT_SESSION_RETENTION;
      return {
        archiveAfterDays: retention.archiveAfterDays,
        deleteAfterDays: retention.deleteAfterDays,
        maxSessions: retention.maxSessions,
        keep: retention.keep ?? DEFAULT_SESSION_RETENTION.keep,
      };
    },
  });
}

/**
 * Runs boot-time session initialization, orphan/worktree sweeps, report recovery, and retention
 * pruning before `harness.resume()` starts pending tasks.
 */
export async function recoverSessionsOnBoot(sessionManager: SessionManager): Promise<void> {
  await sessionManager.ensureMain(ROOT_CONVERSATION_ID);
  await sessionManager.normalizePhases();
  // #126: anything still busy belongs to a process that is gone — say so before it is forgotten.
  await sessionManager.sweepOrphanedSessions().catch((error: unknown) => {
    console.error("[pi-phoenix] Session boot sweep failed:", error);
  });
  // #158: an orphaned worktree is a silent disk-filler; reclaim what is clean, report what is not.
  await sessionManager.sweepWorktrees().catch((error: unknown) => {
    console.error("[pi-phoenix] Worktree boot sweep failed:", error);
  });
  await sessionManager.recoverReports();
  // Retention runs at boot (idempotent, non-fatal) so the store cannot grow unbounded.
  const pruneResult = await sessionManager.pruneSessions().catch(() => undefined);
  if (
    pruneResult !== undefined &&
    pruneResult.plan.archive.length + pruneResult.plan.delete.length > 0
  ) {
    console.log(
      `[pi-phoenix] Session retention: archived ${String(pruneResult.plan.archive.length)}, deleted ${String(pruneResult.plan.delete.length)}.`,
    );
  }
}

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
