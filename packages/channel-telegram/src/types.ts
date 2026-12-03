import type { Context } from "@earendil-works/chord/context";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import type {
  BackupEntry,
  DeployReport,
  OpenCodeAuthSummary,
  PersonaManager,
  PhoenixConfigStore,
  ResolvedUserAccess,
  SessionSupervisorConfig,
  ThinkingResolution,
  ToolExposure,
} from "@pi-phoenix/core";
import type { MemoryManager } from "@pi-phoenix/memory/storage";
import type { Bot } from "grammy";
import type { SessionSummaryPayload } from "./format/session-blocks.ts";

export interface CronJobSummary {
  id: string;
  name: string;
  schedule: string;
  lastStatus: string | null;
  lastSummary: string | null;
}

export interface ApprovalPromptPayload {
  requestId: string;
  toolName: string;
  summary: string;
  expiresAt: number;
}

export interface UsageSummaryPayload {
  updatedAt: string;
  totals: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    costUsd: number;
  };
  models: Record<
    string,
    {
      input?: number;
      output?: number;
      totalTokens?: number;
      cost?: { total?: number };
    }
  >;
  activeTasks: number;
}

export interface PhoenixChannelRuntime {
  readonly configStore: PhoenixConfigStore;
  readonly personaManager: PersonaManager;
  readonly memoryManager: MemoryManager;
  readonly cronManager: {
    listJobs(context: Context): Promise<CronJobSummary[]>;
    addJob(
      input: { name: string; schedule: string; prompt: string; deliverToTelegram?: boolean },
      context: Context,
    ): Promise<CronJobSummary>;
    removeJob(id: string, context: Context): Promise<boolean>;
    syncHeartbeatJob(
      heartbeatConfig:
        | { enabled: boolean; intervalMs: number; deliverToTelegram: boolean }
        | undefined,
      context: Context,
    ): Promise<void>;
  };
  reloadPlugins?(): Promise<{ loaded: string[]; errors: string[] }>;
  listPlugins?(): { loaded: string[]; errors: string[] };
  mcpStatus?(): { name: string; connected: boolean; tools: number; error?: string }[];
  reloadMcp?(): Promise<{ name: string; connected: boolean; tools: number; error?: string }[]>;
  resolveApproval?(
    requestId: string,
    allow: boolean,
    decidedBy?: string,
    reason?: string,
  ): Promise<{ ok: boolean; status: string; summary?: string }>;
  getUsage?(): Promise<UsageSummaryPayload>;
  deployReport?(): Promise<DeployReport>;
  hotZoneStatus?(): {
    installed: string[];
    reloaded: string[];
    skipped: string[];
    errors: string[];
  };
  /** Boot-time OpenCode credential resolution (#131) — fingerprints only, never the key. */
  openCodeAuthSummary?(): OpenCodeAuthSummary | undefined;
  sessions?(): Promise<SessionSummaryPayload[]>;
  /** The supervisor policy in force (#126), so `/agents` renders the configured thresholds. */
  supervisorConfig?(): SessionSupervisorConfig;
  steerSession?(key: string, message: string): Promise<{ ok: boolean; error?: string }>;
  /** Resume a session that stopped at its tool-round cap (#141). */
  continueSession?(key: string): Promise<{ ok: boolean; error?: string }>;
  breakLease?(reason?: string): Promise<{ released: string | null }>;
  thinking?(): ThinkingResolution;
  toolExposure?(): ToolExposure & { codemode: boolean };
  /** Queue a host rebuild request. Inert until the owner approves it on the host (#121). */
  requestRebuild?(
    ref: string,
    reason?: string,
  ): Promise<{ id: string; ref: string; digest: string; path: string }>;
  toolUsage?(): Promise<string | null>;
  decisionModelStatus?(): Promise<string | undefined>;
  leaseStatus?(): Promise<{ holder: string | null; expiresAt: number }>;
  pruneSessions?(options?: { dryRun?: boolean }): Promise<{
    plan: { archive: string[]; delete: string[]; protected: string[] };
    applied: boolean;
  }>;
  /** Async since #116: the copy runs in a worker thread, off the event loop. */
  createBackup?(): Promise<BackupEntry>;
  listBackups?(): BackupEntry[];
  compactionStatus?(): string;
  configHealth?(): {
    ok: boolean;
    errors: string[];
    checkedAt: string;
    effective: "file" | "defaults" | "previous";
  };
  backupStatus?(): {
    sets: number;
    newestAt: string | null;
    ageHours: number | null;
    enabled: boolean;
  };
  listSkills?(): Promise<
    {
      name: string;
      title: string;
      description: string;
      executable: boolean;
      useCount: number;
      lastUsedAt: number | null;
    }[]
  >;
  searchSkills?(
    query: string,
    limit?: number,
  ): Promise<
    {
      name: string;
      title: string;
      description: string;
      executable: boolean;
      useCount: number;
      lastUsedAt: number | null;
    }[]
  >;
  showSkill?(name: string): Promise<string>;
  invokeSkill?(
    name: string,
    parameters?: Record<string, unknown>,
  ): Promise<{ mode: "prose" | "executable"; text: string }>;
  listSkillDrafts?(): Promise<
    {
      id: string;
      name: string;
      path: string;
      createdAt: number;
      toolCount: number;
    }[]
  >;
  showSkillDraft?(id: string): string;
  approveSkillDraft?(id: string, name?: string): Promise<{ name: string }>;
  rejectSkillDraft?(id: string): Promise<boolean>;
  resolveTelegramUser(userId: number): ResolvedUserAccess;
  conversationForUser(access: ResolvedUserAccess): Promise<Conversation>;
  setConversationPersona(conversationId: ConversationId, name: string): Promise<string>;
  getConversationPersona(conversationId: ConversationId): Promise<string>;
  prompt(
    content: string,
    options?: {
      requestId?: string;
      whenBusy?: "followUp" | "steer" | "reject";
      conversationId?: ConversationId;
      onProgress?: (statusText: string) => void;
    },
  ): Promise<string>;
  abort(conversationId?: ConversationId): Promise<void>;
  reset(handoff?: string, conversationId?: ConversationId): Promise<void>;
  compact(instructions?: string, conversationId?: ConversationId): Promise<string>;
}

export interface TelegramBridge {
  readonly bot: Bot;
  /** Every command with a handler, so tests can compare it with COMMAND_GROUPS (#121). */
  registeredCommands(): string[];
  start(): Promise<void>;
  stop(): Promise<void>;
  sendOwnerMessage(text: string): Promise<void>;
  sendApprovalPrompt(request: ApprovalPromptPayload): Promise<void>;
}
