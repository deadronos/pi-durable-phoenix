export { describeThinking, resolveThinkingLevel, type ThinkingResolution } from "./thinking.ts";
export {
  DEPLOY_PACKAGES,
  MAX_FILES_PER_TREE,
  type DeployReport,
  type DeployReportInput,
  type OriginRef,
  type TreeDiff,
} from "./deploy-report.ts";
export {
  DEFAULT_SESSION_SUPERVISOR,
  resolveSessionSupervisorConfig,
  sessionIsWedged,
  type SessionSupervisorConfig,
  type SessionSupervisorConfigInput,
  type WedgeView,
} from "./session-supervisor.ts";
export {
  DEFAULT_UNTRUSTED_POLICY,
  isMarkedUntrusted,
  isUntrustedCall,
  markUntrusted,
  resolveUntrustedPolicy,
  sanitizeUntrustedText,
  UNTRUSTED_BEGIN,
  UNTRUSTED_END,
  UNTRUSTED_INSTRUCTION,
  type UntrustedMeta,
  type UntrustedPolicy,
} from "./untrusted.ts";
export {
  formatOriginMarker,
  neutralizeOriginMarkers,
  normalizeProvenance,
  provenanceSource,
  stripOriginMarker,
  withOriginMarker,
  type InputProvenanceData,
  type MessageOrigin,
  type OriginSource,
} from "./origin.ts";
export {
  canonicalJson,
  DEFAULT_LOOP_GUARD,
  DEFAULT_LOOP_GUARD_CONVERSATIONS,
  describeLoopGuard,
  hashText,
  LoopGuard,
  type LoopGuardConfig,
  type LoopGuardCounters,
  LoopGuardSet,
  type LoopVerdict,
  resolveLoopGuardConfig,
  toolCallSignature,
} from "./loop-guard.ts";
export {
  describeToolUsage,
  summarizeToolUsage,
  ToolUsageDoc,
  type ToolUsageState,
  type ToolUsageSummary,
} from "./tool-usage.ts";
export {
  classifyToolExposure,
  describeToolExposure,
  matchesAnyToolPattern,
  matchesToolPattern,
  RECOMMENDED_ALWAYS_OFFERED,
  type ToolExposure,
  type ToolExposurePolicy,
} from "./tool-policy.ts";
export { textOf, thinkingOf } from "./content.ts";
export { collectBoundedBytes } from "./bounded-bytes.ts";
export {
  type BackupEntry,
  type BackupManifestFile,
  type BackupSet,
  type BackupSource,
  type BackupSourceKind,
  type BackupSetRun,
  type BackupWorkerMessage,
  checkSqliteIntegrity,
  createBackupSet,
  createBackupSetAsync,
  createSqliteBackup,
  listBackupSets,
  listBackups,
  pruneBackupSets,
  pruneBackups,
  type SqliteIntegrityResult,
} from "@pi-phoenix/backups";
export { appendAuditEvent, type AuditEvent, readAuditEvents } from "./audit.ts";
export { type ConfigHealth, type ConfigRejection, mergeSectionDefaults } from "./phoenix-config.ts";
export {
  isLoopGuardThresholdOrderValid,
  isTelegramThinkingDisplayValue,
  TELEGRAM_THINKING_DISPLAY_VALUES,
  type TelegramThinkingDisplay,
} from "./phoenix-config-rules.ts";
export {
  INTERVAL_RE,
  nextScheduleTimeMs,
  normalizeScheduleExpression,
  parseCronField,
  validateScheduleExpression,
} from "./cron-schedule.ts";
export { type AgentConfig, loadAgentConfig, recordBootCredentialAudit } from "./config.ts";
export {
  AUTH_AUDIT_FILE,
  AUTH_AUDIT_MAX_BYTES,
  appendAuthAuditEvent,
  getAuthAuditPath,
  type AuthAuditAction,
  type AuthAuditEvent,
} from "./auth-audit.ts";
export {
  describeCheckedStores,
  describeOpenCodeAuth,
  describeStoreLocation,
  extractOpenCodeKeyFromFile,
  fingerprintOpenCodeKey,
  getOpenCodeAuthPath,
  getPiAuthPath,
  hydrateOpenCodeKey,
  OPENCODE_KEY_ENV_VAR,
  openCodeAuthWarningDetails,
  openCodeAuthWarnings,
  readKeyFromStore,
  removeKeyEntries,
  resolveOpenCodeKey,
  summarizeOpenCodeKey,
  type OpenCodeAuthSummary,
  type OpenCodeAuthWarning,
  type OpenCodeAuthWarningCode,
  type OpenCodeKeyResolution,
  type OpenCodeKeySource,
  type OpenCodeStoreCheck,
  type OpenCodeStoreNote,
  type OpenCodeStoreRemoval,
} from "./opencode-credentials.ts";
export {
  type DeployState,
  getIpcPaths,
  type HeartbeatPayload,
  type IpcPaths,
  isValidGitRef,
  oppositeSlot,
  readJsonIfExists,
  type QueuedRebuildRequest,
  type RebuildRequest,
  type RebuildRequestInput,
  type RebuildResult,
  removeFileIfExists,
  type RestartFlagPayload,
  type RollbackNotice,
  type SlotName,
  SWAP_EXIT_CODE,
  type SwapSuccessNotice,
  type WakeupNotice,
  writeFileAtomic,
  writeJsonAtomic,
  writeRebuildRequest,
} from "./ipc.ts";
export {
  ConversationPersonaDoc,
  HEARTBEAT_FILE,
  PERSONA_FILES,
  type PersonaFileName,
  PersonaManager,
  sanitizePersonaName,
} from "./personas.ts";
export {
  createDefaultPhoenixConfig,
  getPhoenixConfigPath,
  type McpServerConfig,
  McpServerConfigSchema,
  type PhoenixBehaviorConfig,
  PhoenixConfigSchema,
  PhoenixConfigStore,
  QueueModeSchema,
  resolvePersonasDir,
  type ThinkingLevel,
  ThinkingLevelSchema,
  type UserRole,
  UserRoleSchema,
  type UserRule,
  UserRuleSchema,
  validatePhoenixConfig,
} from "./phoenix-config.ts";
export {
  redactAndClamp,
  redactConfigSnapshot,
  redactSecrets,
  redactText,
  type RedactionResult,
} from "./redact.ts";
export {
  formatSessionKey,
  formatSessionPrunePlan,
  isActiveSessionState,
  isDelegatedWorkerConversation,
  isSessionSlug,
  isTerminalSessionState,
  MAIN_SESSION_KEY,
  nextSessionKey,
  normalizeSessionPhase,
  normalizeSessionPhases,
  parseSessionKey,
  SESSION_AGENT,
  sessionActivityAt,
  sessionInFlightTools,
  sessionIsContinuable,
  slugifySessionName,
  summarizeSession,
  type SessionKeyParts,
  type SessionKind,
  type SessionModelRef,
  type SessionPhase,
  type SessionPrunePlan,
  type SessionRecord,
  type SessionState,
  WORKER_SESSION_KEY,
} from "./session-contract.ts";
export {
  classifyToolName,
  ConversationRoleDoc,
  evaluateToolPermission,
  getOrCreateUserConversationId,
  isWithinDir,
  type ResolvedUserAccess,
  resolveUserAccess,
  roleCwd,
  type ToolAccessClass,
  type ToolAccessContext,
  UserConversationsDoc,
} from "./roles.ts";
export * from "./control-ui.ts";
export { ControlUiPromptDoc } from "./control-ui-prompt-doc.ts";
export * from "./serialised.ts";
export * from "./compaction.ts";
export * from "./desktop.ts";

export {
  createDecisionModel,
  describeDecisionModel,
  type DecisionHealth,
  type DecisionModel,
  type DecisionModelStatus,
  type DecisionProvider,
  type DecisionRequest,
  type DecisionResult,
} from "./decision-model.ts";
