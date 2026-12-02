import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import {
  DEFAULT_SESSION_SUPERVISOR,
  type AgentConfig,
  type BackupEntry,
  describeOpenCodeAuth,
  describeThinking,
  describeToolExposure,
  type DeployReport,
  formatDeployReport,
  formatSessionPrunePlan,
  isValidGitRef,
  type MemoryManager,
  type OpenCodeAuthSummary,
  oppositeSlot,
  redactAndClamp,
  redactConfigSnapshot,
  redactText,
  type PersonaManager,
  type PhoenixConfigStore,
  type ResolvedUserAccess,
  sanitizePersonaName,
  sessionIsWedged,
  type ThinkingResolution,
  type ToolExposure,
  type UserRole,
  type SessionSupervisorConfig,
} from "@pi-phoenix/core";
import { Bot, type Context as GrammyContext, GrammyError, InlineKeyboard } from "grammy";
import type { TelegramDeliveryQueue, TelegramInput } from "./delivery.ts";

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

export interface SessionSummaryPayload {
  key: string;
  state: string;
  phase: string | null;
  kind: string;
  title: string;
  model: { provider: string; modelId: string } | null;
  updatedAt: number;
  lastSummary: string | null;
  lastError: string | null;
  /** Accounting, so `/agents` answers "did it do anything?" without opening the dashboard (#101). */
  turns?: number;
  usedTokens?: number;
  costUsd?: number;
  readOnly?: boolean;
  /** Liveness (#126): last observable activity, in-flight tools and supervisor nudges. */
  lastActivityAt?: number;
  inFlightTools?: number;
  nudges?: number;
  /** A run is in progress right now, so the session is working even when nothing is in flight. */
  liveRun?: boolean;
  /** A `failed` row that stopped at its tool-round cap and can be resumed (#141). */
  continuable?: boolean;
}

/**
 * One block per session for `/agents`: position, kind, model, age, then what the worker has actually
 * done (`turns`, tokens, cost) — the difference between "parked doing nothing" and "ran and failed"
 * was invisible before (#101).
 */
export function formatSessionBlocks(
  sessions: readonly SessionSummaryPayload[],
  now = Date.now(),
  supervisor: SessionSupervisorConfig = DEFAULT_SESSION_SUPERVISOR,
): string[] {
  return sessions.map((session) => {
    const model =
      session.model === null ? "default" : `${session.model.provider}/${session.model.modelId}`;
    const detail = session.lastError ?? session.lastSummary;
    const age = Math.max(0, Math.round((now - session.updatedAt) / 60_000));
    const work: string[] = [];
    if (session.turns !== undefined) work.push(`${String(session.turns)} turn(s)`);
    if (session.usedTokens !== undefined && session.usedTokens > 0) {
      work.push(`${(session.usedTokens / 1_000).toFixed(1)}k tok`);
    }
    if (session.costUsd !== undefined && session.costUsd > 0) {
      work.push(`$${session.costUsd.toFixed(3)}`);
    }
    const kind = session.readOnly === true ? `${session.kind} · read-only` : session.kind;
    const liveness = describeLiveness(session, now, supervisor);
    return [
      `• ${session.key}`,
      `  ${describeSessionPosition(session)} · ${kind} · ${model} · ${String(age)}m ago`,
      work.length > 0 ? `  ${work.join(" · ")}` : null,
      liveness === null ? null : `  ${liveness}`,
      detail === null ? null : `  ${detail.slice(0, 140)}`,
    ]
      .filter((line): line is string => line !== null)
      .join("\n");
  });
}

/**
 * Liveness line for `/agents` (#126): the activity signal the supervisor decides on, so a wedged
 * session is visible before the supervisor reclaims it — `last activity 12m ago`, `nudge 1/2`, and
 * an explicit `wedged` marker once a reclaim is imminent.
 */
function describeLiveness(
  session: SessionSummaryPayload,
  now: number,
  supervisor: SessionSupervisorConfig,
): string | null {
  const lastActivityAt = session.lastActivityAt;
  const idleMs = lastActivityAt === undefined ? 0 : Math.max(0, now - lastActivityAt);
  const parts: string[] = [];
  if (lastActivityAt !== undefined) parts.push(`last activity ${formatIdleAgo(idleMs)} ago`);
  if ((session.inFlightTools ?? 0) > 0) {
    parts.push(`${String(session.inFlightTools)} tool(s) in flight`);
  }
  if ((session.nudges ?? 0) > 0) {
    // The configured cap, not a hardcoded 2 (#126 review P2): `minNudges` is hot-reloadable, and a
    // view that disagrees with the policy is how an operator learns to distrust the view.
    parts.push(`nudge ${String(session.nudges)}/${String(supervisor.minNudges)}`);
  }
  if (sessionIsWedged(session, now, supervisor)) parts.push("⚠️ wedged");
  return parts.length === 0 ? null : parts.join(" · ");
}

function formatIdleAgo(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${String(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${String(hours)}h` : `${String(hours)}h ${String(rest)}m`;
}

/** GrammY throws non-Error values; log a redacted message rather than a raw object dump. */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/**
 * Render the whole config for Telegram. The file goes out verbatim otherwise: `desktop.vnc.password`
 * is ≤8 characters by design (RFB truncates), so pattern-based redaction alone lets it through.
 * Field-name scrubbing runs first, then the text patterns as a second line of defence.
 */
export function formatConfigSnapshot(config: unknown): string {
  return redactText(JSON.stringify(redactConfigSnapshot(config), null, 2));
}

/**
 * `/agents` position column. The raw `phase` token leaked internal vocabulary, and a lingering
 * phase on a settled row looked like a live position (#52) — describe it instead.
 */
function describeSessionPosition(session: SessionSummaryPayload): string {
  if (session.state === "running" && session.phase === "awaiting-run") {
    return "running (parked at turn boundary)";
  }
  // #141: a cap stop is not a failure, and the position column is where the owner looks first.
  if (session.state === "interrupted" && session.continuable === true) {
    return "interrupted by restart — resumable (/resume)";
  }
  if (session.state === "failed" && session.continuable === true) {
    return "paused at turn limit — resumable (/resume)";
  }
  return session.phase === null ? session.state : `${session.state} (${session.phase})`;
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

const TELEGRAM_MAX_MESSAGE_LEN = 4_000;

export function splitTelegramMessage(text: string): string[] {
  if (text.length <= TELEGRAM_MAX_MESSAGE_LEN) {
    return [text];
  }
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > TELEGRAM_MAX_MESSAGE_LEN) {
    let splitAt = remaining.lastIndexOf("\n", TELEGRAM_MAX_MESSAGE_LEN);
    if (splitAt < TELEGRAM_MAX_MESSAGE_LEN / 2) {
      splitAt = TELEGRAM_MAX_MESSAGE_LEN;
    }
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

/** Live-progress messages are clamped well below Telegram's 4096 limit. */
const LIVE_MESSAGE_MAX_CHARS = 3_500;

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
  queue.enqueueMessage(id, chatId, splitTelegramMessage(redactText(text)));
}

class TelegramInputPersistenceError extends Error {}

export interface TelegramBridge {
  readonly bot: Bot;
  /** Every command with a handler, so tests can compare it with COMMAND_GROUPS (#121). */
  registeredCommands(): string[];
  start(): Promise<void>;
  stop(): Promise<void>;
  sendOwnerMessage(text: string): Promise<void>;
  sendApprovalPrompt(request: ApprovalPromptPayload): Promise<void>;
}

/**
 * The facts `/start` and `/status` both render (#121). One definition keeps the two commands, the
 * `setMyCommands` menu and README.md from drifting apart again.
 */
export interface StatusSnapshot {
  slot: "blue" | "green";
  generation: number;
  owner: boolean;
  pid?: number;
  stagingDir?: string;
  model: string;
  compaction?: string;
  configHealth?: {
    ok: boolean;
    errors: string[];
    effective: "file" | "defaults" | "previous";
  };
  hotZone?: { installed: string[]; errors: string[] };
  /** Which credential store the running process hydrated (#131), fingerprints only. */
  providerAuth?: OpenCodeAuthSummary;
  toolExposure?: ToolExposure & { codemode: boolean };
  thinking?: ThinkingResolution;
  toolUsage?: string | null;
  decisionModel?: string;
  interruptedSessions?: number;
  backups?: { enabled: boolean; sets: number; newestAt: string | null; ageHours: number | null };
}

export function formatStatusLines(input: StatusSnapshot): string[] {
  const lines = [`Slot: ${input.slot} (gen ${String(input.generation)})`];
  if (input.owner) {
    if (input.stagingDir !== undefined) {
      lines.push(`Staging: ${oppositeSlot(input.slot)} (${input.stagingDir})`);
    }
    if (input.pid !== undefined) lines.push(`PID: ${String(input.pid)}`);
    if (input.decisionModel !== undefined) lines.push(`Decision model: ${input.decisionModel}`);
    if (input.hotZone !== undefined) {
      const errors =
        input.hotZone.errors.length > 0 ? `, ${String(input.hotZone.errors.length)} error(s)` : "";
      lines.push(`Hot zone: ${String(input.hotZone.installed.length)} module(s)${errors}`);
    }
  }
  lines.push(`Model: ${input.model}`);
  // #131: "pi says ready, Phoenix says not configured" was invisible. Name the winning store —
  // or say plainly that there is none, and list what was checked.
  if (input.providerAuth !== undefined) {
    lines.push(describeOpenCodeAuth(input.providerAuth));
    // #140 P2-3: the disagreement and env-precedence warnings were printed only when nothing was
    // configured — i.e. never in the one state where two surfaces disagree. The two the line above
    // already states (no key, pi fallback) are skipped so nothing appears twice (#140 P2-7).
    for (const warning of input.providerAuth.warningDetails) {
      if (warning.code === "unconfigured" || warning.code === "pi-fallback") continue;
      lines.push(`  ⚠️ ${warning.message}`);
    }
  }
  // The cap that decides when context is summarised is worth seeing (#104).
  if (input.compaction !== undefined) lines.push(`Compaction: ${input.compaction}`);
  // A rejected config used to be a console.warn nobody reads (#57 follow-up).
  if (input.configHealth !== undefined && !input.configHealth.ok) {
    const where =
      input.configHealth.effective === "defaults"
        ? "running on built-in defaults"
        : "keeping last valid values";
    lines.push(`Config: ⚠️ INVALID (${where})`);
    for (const error of input.configHealth.errors.slice(0, 3)) lines.push(`  • ${error}`);
  }
  if (input.toolExposure !== undefined) {
    lines.push(
      `Tools: ${describeToolExposure(input.toolExposure)} · code mode ${input.toolExposure.codemode ? "on" : "off"}`,
    );
  }
  if (input.thinking !== undefined) lines.push(`Thinking: ${describeThinking(input.thinking)}`);
  if (input.toolUsage !== undefined && input.toolUsage !== null) lines.push(input.toolUsage);
  // Backups used to fail silently (#57): make staleness visible where the owner already looks.
  if (input.owner && input.backups !== undefined) {
    if (!input.backups.enabled) {
      lines.push("Backups: disabled in phoenix.config.json");
    } else if (input.backups.newestAt === null) {
      lines.push("Backups: none yet (scheduled backup has not run)");
    } else {
      lines.push(
        `Backups: ${String(input.backups.sets)} set(s), newest ${String(input.backups.ageHours)}h ago`,
      );
    }
  }
  if (input.owner && (input.interruptedSessions ?? 0) > 0) {
    lines.push(
      `Interrupted sessions: ${String(input.interruptedSessions)} resumable via /agents and /resume`,
    );
  }
  return lines;
}

interface PhoenixContext extends GrammyContext {
  phoenixAccess?: ResolvedUserAccess;
}

/**
 * Reply with redacted text (#121 review): the shared error wrapper redacts, but inline `catch`
 * blocks interpolated `err.message` and model output straight into `ctx.reply`. Model output is the
 * risky case — a compaction summary can quote file contents.
 */
async function replyRedacted(
  ctx: { reply: (text: string) => Promise<unknown> },
  text: string,
): Promise<void> {
  await ctx.reply(redactText(text)).catch(() => undefined);
}

/**
 * The single command table (#121): `/help` and the ☰ menu (`setMyCommands`) are generated from this
 * list, and `README.md` is kept in step by a test that parses its command table and compares it with
 * this one — README is hand-written markdown, so "derives from" needed something that fails when it
 * stops being true.
 */
export const TELEGRAM_COMMAND_GROUPS: ReadonlyArray<{
  title: string;
  commands: ReadonlyArray<[string, string]>;
}> = [
  {
    title: "Everyday",
    commands: [
      ["start", "greeting, slot, model and health at a glance"],
      ["status", "slot, staging, model, config health, tools, backups"],
      ["help", "this list"],
      ["compact", "compact the conversation context"],
      ["reset", "start a fresh conversation (optional handoff text)"],
      ["steer", "inject a steering message into the active run"],
      ["abort", "stop the active run"],
      ["usage", "token usage and cost so far"],
    ],
  },
  {
    title: "Deploy",
    commands: [
      ["deploy", "drift between live slot, image and origin/main"],
      ["rebuild", "queue a host rebuild; you approve it on the host"],
    ],
  },
  {
    title: "Data & config",
    commands: [
      ["backup", "list backup sets, or /backup now to create one"],
      ["config", "current phoenix.config.json with secrets redacted"],
      ["roles", "list user roles"],
      ["allow", "grant or update a user role"],
      ["revoke", "revoke a user's access"],
      ["persona", "list or switch the conversation persona"],
    ],
  },
  {
    title: "Sessions & memory",
    commands: [
      ["agents", "subagent sessions, staging lease and retention"],
      ["agent", "message a running subagent session"],
      ["resume", "resume an interrupted or turn-limited subagent"],
      ["memory", "list or search long-term memory"],
      ["skill", "list, search, show or invoke reusable skills"],
    ],
  },
  {
    title: "Integrations",
    commands: [
      ["plugins", "list or hot-reload workspace plugins"],
      ["mcp", "inspect or reconnect MCP servers"],
      ["cron", "manage durable recurring jobs"],
      ["heartbeat", "toggle or inspect proactive checks"],
    ],
  },
];

/** Plain text on purpose: no `parse_mode`, so agent/tool text can never be read as markup. */
export function formatHelpText(
  groups: typeof TELEGRAM_COMMAND_GROUPS = TELEGRAM_COMMAND_GROUPS,
): string {
  const lines = ["Commands (anything else, just talk to me):"];
  for (const group of groups) {
    lines.push("", group.title);
    for (const [name, description] of group.commands) {
      lines.push(`/${name} — ${description}`);
    }
  }
  lines.push("", "Tip: the ☰ menu on your phone has all of them.");
  return lines.join("\n");
}

export function createTelegramBridge(
  config: AgentConfig,
  runtime: PhoenixChannelRuntime,
  queue: TelegramDeliveryQueue,
  onPollingError: (error: unknown) => void,
): TelegramBridge {
  const bot = new Bot<PhoenixContext>(config.telegramBotToken);

  // RBAC lookup middleware
  bot.use(async (ctx, next) => {
    const userId = ctx.from?.id;
    if (userId === undefined) {
      return;
    }
    const access = runtime.resolveTelegramUser(userId);
    if (!access.allowed) {
      console.warn(
        `[pi-phoenix] Ignored message from unauthorized Telegram user: ${String(userId)}`,
      );
      return;
    }
    ctx.phoenixAccess = access;
    await next();
  });

  const requireOwner = async (ctx: PhoenixContext): Promise<ResolvedUserAccess | undefined> => {
    const access = ctx.phoenixAccess;
    if (!access || access.role !== "owner") {
      await ctx.reply("⛔ This command requires the owner role.");
      return undefined;
    }
    return access;
  };

  // #121: one registration point, so a test can assert that everything /help and setMyCommands
  // advertise actually has a handler (a menu entry that is silently dropped is the bug).
  const registeredCommands = new Set<string>();
  function command(
    name: string,
    handler: (ctx: PhoenixContext & { match: string }) => unknown,
  ): void {
    registeredCommands.add(name);
    bot.command(name, handler);
  }

  // #121: an exception inside /deploy or /skill used to only reach stderr, leaving the chat with
  // no reply at all. The wrapper answers with a redacted message; the error is still logged.
  bot.use(async (ctx, next) => {
    try {
      await next();
    } catch (error) {
      if (error instanceof TelegramInputPersistenceError) throw error;
      console.error("[pi-phoenix] Telegram command failed:", redactText(errorText(error)));
      const detail = redactAndClamp(error instanceof Error ? error.message : String(error), 500);
      await ctx.reply(`❌ That command failed: ${detail}`).catch(() => undefined);
    }
  });

  async function collectStatusLines(access: ResolvedUserAccess): Promise<string[]> {
    const behavior = runtime.configStore.get();
    return formatStatusLines({
      slot: config.slot,
      generation: config.generation,
      owner: access.role === "owner",
      pid: process.pid,
      stagingDir: config.stagingDir,
      hotZone: runtime.hotZoneStatus?.(),
      providerAuth: runtime.openCodeAuthSummary?.(),
      model: `${behavior.model.provider}/${behavior.model.modelId}`,
      compaction: runtime.compactionStatus?.(),
      configHealth: runtime.configHealth?.(),
      toolExposure: runtime.toolExposure?.(),
      thinking: runtime.thinking?.(),
      toolUsage: await runtime.toolUsage?.(),
      decisionModel: access.role === "owner" ? await runtime.decisionModelStatus?.() : undefined,
      backups: runtime.backupStatus?.(),
      interruptedSessions:
        access.role === "owner"
          ? (await runtime.sessions?.())?.filter(
              (session) => session.state === "interrupted" && session.continuable === true,
            ).length
          : undefined,
    });
  }

  command("start", async (ctx) => {
    const access = ctx.phoenixAccess!;
    const conv = await runtime.conversationForUser(access);
    const persona = await runtime.getConversationPersona(conv.id);
    await ctx.reply(
      redactText(
        [
          "pi-phoenix is online.",
          `Role: ${access.role} | Persona: ${persona}`,
          ...(await collectStatusLines(access)),
        ].join("\n"),
      ),
    );
  });

  command("help", async (ctx) => {
    await ctx.reply(formatHelpText());
  });

  command("status", async (ctx) => {
    const access = ctx.phoenixAccess!;
    const conv = await runtime.conversationForUser(access);
    const persona = await runtime.getConversationPersona(conv.id);
    await ctx.reply(
      redactText(
        [
          `Role: ${access.role} (conv #${String(conv.id)})`,
          `Persona: ${persona}`,
          ...(await collectStatusLines(access)),
        ].join("\n"),
      ),
    );
  });

  command("deploy", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    if (!runtime.deployReport) {
      await ctx.reply("Deploy report is not available in this build.");
      return;
    }
    const report = await runtime.deployReport();
    // #121: the timestamp timezone is no longer a hardcoded Europe/Berlin; UTC is unambiguous.
    await sendChunked((chunk) => ctx.reply(chunk), formatDeployReport(report));
  });

  command("rebuild", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    if (runtime.requestRebuild === undefined) {
      await ctx.reply(
        "Rebuild requests are not available in this build. Use the agent's phoenix_request_rebuild tool instead.",
      );
      return;
    }
    const [requested, ...reasonParts] = (ctx.match ?? "").trim().split(/\s+/);
    const ref = requested === undefined || requested === "" ? "main" : requested;
    if (!isValidGitRef(ref)) {
      await ctx.reply(
        `Invalid git ref "${ref}". Use a branch name like main or a full 40-character commit SHA.`,
      );
      return;
    }
    const queued = await runtime.requestRebuild(ref, reasonParts.join(" "));
    // Be explicit: queueing is not building. The host broker refuses any request the owner has
    // not approved on the host, so a reply that implies "rebuilding now" would be a lie (#121).
    await ctx.reply(
      redactText(
        [
          `🧱 Rebuild request ${queued.id} queued for ${queued.ref}.`,
          "Nothing is rebuilt yet: the host broker only runs a request it has approved.",
          "On the host, approve this exact request with:",
          `node deploy/host-deploy-broker.ts --approve ${queued.id} ${queued.digest}`,
          "The broker also refuses a dirty host tree, a request older than 15 minutes, or one during the rebuild cooldown.",
        ].join("\n"),
      ),
    );
  });

  command("agents", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    if (runtime.sessions === undefined) {
      await ctx.reply("Sessions are not available in this build.");
      return;
    }
    const match = (ctx.match ?? "").trim();
    if (match.startsWith("lease")) {
      if (runtime.breakLease === undefined) {
        await ctx.reply("Lease controls are not available in this build.");
        return;
      }
      if (!match.includes("--break")) {
        const lease = await runtime.leaseStatus?.();
        await ctx.reply(
          lease === undefined || lease.holder === null
            ? "No staging lease is held."
            : `Staging lease held by ${lease.holder} (expires in ${String(Math.max(0, Math.round((lease.expiresAt - Date.now()) / 1000)))}s). Use /agents lease --break to clear a wedged one.`,
        );
        return;
      }
      const result = await runtime.breakLease("force-released via /agents lease --break");
      await ctx.reply(
        result.released === null
          ? "No staging lease is held."
          : `🧹 Cleared the staging lease held by ${result.released}.`,
      );
      return;
    }
    if (match === "prune" || match === "prune --dry-run") {
      if (runtime.pruneSessions === undefined) {
        await ctx.reply("Retention is not available in this build.");
        return;
      }
      const result = await runtime.pruneSessions({ dryRun: match.includes("--dry-run") });
      await ctx.reply(
        [
          result.applied ? "🧹 Retention applied." : "🧹 Dry run — nothing changed.",
          formatSessionPrunePlan(result.plan),
        ].join("\n"),
      );
      return;
    }
    const sessions = await runtime.sessions();
    if (sessions.length === 0) {
      await ctx.reply(
        "No sessions recorded yet. Spawn one and ask the agent to background a task.",
      );
      return;
    }
    const lease = await runtime.leaseStatus?.();
    const active = sessions.filter(
      (session) => session.kind !== "main" && session.state === "running",
    );
    const header: string[] = [];
    if (lease !== undefined && lease.holder !== null) {
      const secondsLeft = Math.max(0, Math.round((lease.expiresAt - Date.now()) / 1_000));
      header.push(`Staging lease: ${lease.holder} (releases in ${String(secondsLeft)}s)`);
    }
    header.push(
      `${String(active.length)} running of ${String(sessions.length)} session(s)${
        lease?.holder == null ? " · no write lease held" : ""
      }`,
    );

    const lines = formatSessionBlocks(
      sessions,
      Date.now(),
      runtime.supervisorConfig?.() ?? DEFAULT_SESSION_SUPERVISOR,
    );
    await sendChunked((chunk) => ctx.reply(chunk), `${header.join("\n")}\n\n${lines.join("\n\n")}`);
  });

  command("agent", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    if (runtime.steerSession === undefined) {
      await ctx.reply("Sessions are not available in this build.");
      return;
    }
    const [key, ...rest] = (ctx.match ?? "").trim().split(/\s+/);
    if (key === undefined || key === "" || rest.length === 0) {
      await ctx.reply("Usage: /agent <session-key> <message>");
      return;
    }
    const result = await runtime.steerSession(key, rest.join(" "));
    await replyRedacted(
      ctx,
      result.ok ? `Steered ${key}.` : `Failed: ${result.error ?? "unknown error"}`,
    );
  });

  command("resume", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    if (runtime.continueSession === undefined) {
      await ctx.reply("Sessions are not available in this build.");
      return;
    }
    const key = (ctx.match ?? "").trim();
    if (key === "") {
      await ctx.reply("Usage: /resume <session-key> (see /agents for a row marked resumable)");
      return;
    }
    const result = await runtime.continueSession(key);
    await replyRedacted(
      ctx,
      result.ok
        ? `▶️ Resumed ${key}. Its report arrives when the run settles.`
        : `Failed: ${result.error ?? "unknown error"}`,
    );
  });

  command("config", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    await sendChunked(
      (chunk) => ctx.reply(chunk),
      `Current phoenix.config.json:\n${formatConfigSnapshot(runtime.configStore.get())}`,
    );
  });

  command("roles", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    const behavior = runtime.configStore.get();
    const lines = [
      `Allowlist only: ${behavior.roles.allowlistOnly} | Default role: ${behavior.roles.defaultRole}`,
      "",
      "Users:",
      ...Object.entries(behavior.roles.users).map(
        ([id, rule]) =>
          `- ${id}: ${rule.role} (persona=${rule.persona ?? behavior.personas.defaultPersona}${rule.note ? ` · ${rule.note}` : ""})`,
      ),
    ];
    await ctx.reply(lines.join("\n"));
  });

  command("allow", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    const parts = (ctx.match ?? "").trim().split(/\s+/).filter(Boolean);
    const targetId = parts[0];
    const roleRaw = (parts[1] ?? "trusted").toLowerCase();
    if (!targetId || !/^\d+$/.test(targetId)) {
      await ctx.reply("Usage: /allow <telegram_user_id> [trusted|guest|owner]");
      return;
    }
    if (roleRaw !== "owner" && roleRaw !== "trusted" && roleRaw !== "guest") {
      await ctx.reply("Invalid role. Choose one of: owner, trusted, guest.");
      return;
    }
    const role: UserRole = roleRaw;
    const result = runtime.configStore.update((prev) => ({
      ...prev,
      roles: {
        ...prev.roles,
        users: {
          ...prev.roles.users,
          [targetId]: {
            role,
            persona: prev.roles.users[targetId]?.persona ?? prev.personas.defaultPersona,
          },
        },
      },
    }));
    if (!result.ok) {
      await replyRedacted(ctx, `Failed to update role: ${result.errors.join("; ")}`);
      return;
    }
    await ctx.reply(`✅ User ${targetId} is now "${role}".`);
  });

  command("revoke", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    const targetId = (ctx.match ?? "").trim();
    if (!targetId || !/^\d+$/.test(targetId)) {
      await ctx.reply("Usage: /revoke <telegram_user_id>");
      return;
    }
    if (Number.parseInt(targetId, 10) === config.allowedTelegramUserId) {
      await ctx.reply("⛔ Cannot revoke the primary owner from ALLOWED_TELEGRAM_USER_ID.");
      return;
    }
    const result = runtime.configStore.update((prev) => {
      const nextUsers = { ...prev.roles.users };
      delete nextUsers[targetId];
      return {
        ...prev,
        roles: {
          ...prev.roles,
          users: nextUsers,
        },
      };
    });
    if (!result.ok) {
      await replyRedacted(ctx, `Failed to revoke user: ${result.errors.join("; ")}`);
      return;
    }
    await ctx.reply(`✅ Revoked access for user ${targetId}.`);
  });

  command("persona", async (ctx) => {
    const access = ctx.phoenixAccess!;
    const conv = await runtime.conversationForUser(access);
    const arg = (ctx.match ?? "").trim();

    if (!arg) {
      const active = await runtime.getConversationPersona(conv.id);
      const all = runtime.personaManager.listPersonas();
      await ctx.reply(
        `Active persona: ${active}\nAvailable personas: ${all.join(", ")}\nSwitch with /persona <name>`,
      );
      return;
    }

    const targetName = sanitizePersonaName(arg);
    const exists = runtime.personaManager.personaExists(targetName);
    if (!exists && access.role !== "owner") {
      await ctx.reply(
        `⛔ Persona "${targetName}" does not exist. Only an owner can create new personas.`,
      );
      return;
    }

    const assigned = await runtime.setConversationPersona(conv.id, targetName);
    await ctx.reply(
      exists
        ? `✅ Switched persona to "${assigned}".`
        : `✅ Created & switched to new persona "${assigned}" at ${runtime.personaManager.getPersonasDir()}/${assigned}/`,
    );
  });

  command("plugins", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    const arg = (ctx.match ?? "").trim().toLowerCase();
    const res = arg === "reload" ? await runtime.reloadPlugins?.() : runtime.listPlugins?.();
    if (!res) {
      await ctx.reply("Plugin loader is not enabled.");
      return;
    }
    const lines = [
      arg === "reload" ? "🔄 Reloaded plugins:" : "🔌 Loaded plugins:",
      res.loaded.length > 0 ? res.loaded.map((p) => `• ${p}`).join("\n") : "(none)",
      ...(res.errors.length > 0 ? ["", "Errors:", ...res.errors.map((e) => `⚠️ ${e}`)] : []),
      "",
      "Reload live with: /plugins reload",
    ];
    await sendChunked((chunk) => ctx.reply(chunk), lines.join("\n"));
  });

  command("skill", async (ctx) => {
    const raw = (ctx.match ?? "").trim();
    const [action = "list", ...parts] = raw.split(/\s+/);

    if (action === "list" || action === "search") {
      if (action === "search" && parts.length === 0) {
        await ctx.reply("Usage: /skill search <query>");
        return;
      }
      const skills =
        action === "search"
          ? await runtime.searchSkills?.(parts.join(" "))
          : await runtime.listSkills?.();
      if (skills === undefined) {
        await ctx.reply("Skills are not available in this build.");
        return;
      }
      if (skills.length === 0) {
        await ctx.reply(
          action === "search" ? "No skill matches found." : "No published skills yet.",
        );
        return;
      }
      const lines = skills.map((skill) => {
        const lastUsed =
          skill.lastUsedAt === null
            ? "never"
            : new Date(skill.lastUsedAt).toISOString().slice(0, 16).replace("T", " ");
        return `• ${skill.name} — ${skill.description}\n  ${skill.executable ? "typed" : "prose"} · used ${String(skill.useCount)} · last ${lastUsed}`;
      });
      await sendChunked((chunk) => ctx.reply(chunk), lines.join("\n\n"));
      return;
    }

    if (action === "show") {
      const name = parts[0];
      if (!name || runtime.showSkill === undefined) {
        await ctx.reply("Usage: /skill show <name>");
        return;
      }
      await sendChunked((chunk) => ctx.reply(chunk), await runtime.showSkill(name));
      return;
    }

    if (action === "invoke") {
      if (!(await requireOwner(ctx))) return;
      const name = parts.shift();
      if (!name || runtime.invokeSkill === undefined) {
        await ctx.reply("Usage: /skill invoke <name> [JSON parameters]");
        return;
      }
      let parameters: Record<string, unknown> = {};
      if (parts.length > 0) {
        try {
          const parsed: unknown = JSON.parse(parts.join(" "));
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("parameters must be a JSON object");
          }
          parameters = parsed as Record<string, unknown>;
        } catch (error) {
          await ctx.reply(
            `Invalid skill parameters: ${error instanceof Error ? error.message : String(error)}`,
          );
          return;
        }
      }
      const result = await runtime.invokeSkill(name, parameters);
      await sendChunked((chunk) => ctx.reply(chunk), result.text);
      return;
    }

    if (action === "drafts") {
      if (!(await requireOwner(ctx))) return;
      const drafts = await runtime.listSkillDrafts?.();
      if (drafts === undefined) {
        await ctx.reply("Skill drafts are not available in this build.");
        return;
      }
      await sendChunked(
        (chunk) => ctx.reply(chunk),
        drafts.length === 0
          ? "No staged skill drafts."
          : drafts
              .map(
                (draft) =>
                  `• ${draft.id} — ${String(draft.toolCount)} tools · ${new Date(draft.createdAt).toISOString()}`,
              )
              .join("\n"),
      );
      return;
    }

    if (action === "show-draft") {
      if (!(await requireOwner(ctx))) return;
      const id = parts[0];
      if (!id || runtime.showSkillDraft === undefined) {
        await ctx.reply("Usage: /skill show-draft <id>");
        return;
      }
      await sendChunked((chunk) => ctx.reply(chunk), runtime.showSkillDraft(id));
      return;
    }

    if (action === "approve" || action === "reject") {
      if (!(await requireOwner(ctx))) return;
      const id = parts[0];
      if (!id) {
        await ctx.reply(
          action === "approve" ? "Usage: /skill approve <id> [name]" : "Usage: /skill reject <id>",
        );
        return;
      }
      if (action === "approve") {
        if (runtime.approveSkillDraft === undefined) {
          await ctx.reply("Skill approval is not available in this build.");
          return;
        }
        const approved = await runtime.approveSkillDraft(id, parts[1]);
        await ctx.reply(`✅ Published skill "${approved.name}".`);
      } else {
        if (runtime.rejectSkillDraft === undefined) {
          await ctx.reply("Skill rejection is not available in this build.");
          return;
        }
        const removed = await runtime.rejectSkillDraft(id);
        await ctx.reply(removed ? `🗑️ Rejected draft "${id}".` : `Draft "${id}" not found.`);
      }
      return;
    }

    await ctx.reply(
      "Usage: /skill list | search <query> | show <name> | invoke <name> [JSON] | drafts | show-draft <id> | approve <id> [name] | reject <id>",
    );
  });

  command("mcp", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    const arg = (ctx.match ?? "").trim().toLowerCase();
    const servers = arg === "reload" ? await runtime.reloadMcp?.() : runtime.mcpStatus?.();
    if (!servers || servers.length === 0) {
      await ctx.reply(
        "No MCP servers configured in phoenix.config.json (`mcp.servers`).\nReload after editing with: /mcp reload",
      );
      return;
    }
    const lines = servers.map(
      (s) =>
        `• ${s.name}: ${s.connected ? `connected (${s.tools} tools)` : `disconnected${s.error ? ` — ${s.error}` : ""}`}`,
    );
    await sendChunked((chunk) => ctx.reply(chunk), lines.join("\n"));
  });

  command("cron", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    const raw = (ctx.match ?? "").trim();

    if (!raw || raw === "list") {
      const jobs = await runtime.cronManager.listJobs(BACKGROUND_CONTEXT);
      if (jobs.length === 0) {
        await ctx.reply(
          "No cron jobs scheduled.\nAdd one with: /cron add @every 30m | Check disk space",
        );
        return;
      }
      const lines = jobs.map(
        (j) =>
          `• ${j.id} (${j.name}) — "${j.schedule}" · status=${j.lastStatus ?? "pending"}${j.lastSummary ? ` · ${j.lastSummary.slice(0, 80)}` : ""}`,
      );
      await sendChunked((chunk) => ctx.reply(chunk), lines.join("\n"));
      return;
    }

    if (raw.startsWith("add ")) {
      const rest = raw.slice(4).trim();
      const pipeIdx = rest.indexOf("|");
      if (pipeIdx === -1) {
        await ctx.reply("Usage: /cron add <schedule> | <prompt>");
        return;
      }
      const schedule = rest.slice(0, pipeIdx).trim();
      const promptText = rest.slice(pipeIdx + 1).trim();
      if (!schedule || !promptText) {
        await ctx.reply("Usage: /cron add <schedule> | <prompt>");
        return;
      }
      try {
        const job = await runtime.cronManager.addJob(
          { name: promptText.slice(0, 32), schedule, prompt: promptText },
          BACKGROUND_CONTEXT,
        );
        await ctx.reply(`✅ Scheduled "${job.id}" (${job.schedule}).`);
      } catch (err) {
        await replyRedacted(ctx, `❌ ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    if (raw.startsWith("remove ")) {
      const id = raw.slice(7).trim();
      const ok = await runtime.cronManager.removeJob(id, BACKGROUND_CONTEXT);
      await ctx.reply(ok ? `✅ Removed cron job "${id}".` : `❌ Cron job "${id}" not found.`);
      return;
    }

    await ctx.reply("Usage:\n/cron list\n/cron add <schedule> | <prompt>\n/cron remove <id>");
  });

  command("heartbeat", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    const arg = (ctx.match ?? "").trim().toLowerCase();
    if (arg === "on" || arg === "off") {
      const enabled = arg === "on";
      const updated = runtime.configStore.update((prev) => ({
        ...prev,
        heartbeat: {
          enabled,
          intervalMs: prev.heartbeat?.intervalMs ?? 1_800_000,
          deliverToTelegram: prev.heartbeat?.deliverToTelegram ?? true,
          quietHours: prev.heartbeat?.quietHours,
        },
      }));
      if (!updated.ok) {
        await replyRedacted(ctx, `❌ ${updated.errors.join("; ")}`);
        return;
      }
      await runtime.cronManager.syncHeartbeatJob(updated.value.heartbeat, BACKGROUND_CONTEXT);
      await ctx.reply(`💓 Proactive heartbeat ${enabled ? "enabled" : "disabled"}.`);
      return;
    }

    const hb = runtime.configStore.get().heartbeat;
    await ctx.reply(
      `Heartbeat: ${hb?.enabled ? "enabled" : "disabled"} (interval=${Math.round((hb?.intervalMs ?? 1_800_000) / 1000)}s)\nToggle with /heartbeat on | off`,
    );
  });

  command("memory", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    const query = (ctx.match ?? "").trim();
    if (!query) {
      const files = runtime.memoryManager.listFiles();
      await ctx.reply(
        files.length > 0
          ? `Memory files:\n${files.map((f) => `• ${f}`).join("\n")}\n\nSearch with: /memory <query>`
          : "No memory files yet. Search with: /memory <query>",
      );
      return;
    }
    const hits = runtime.memoryManager.search(query, 6);
    if (hits.length === 0) {
      await ctx.reply("No memory matches found.");
      return;
    }
    const text = hits.map((h) => `• ${h.path} (${h.heading}):\n${h.snippet}`).join("\n\n");
    await sendChunked((chunk) => ctx.reply(chunk), text);
  });

  command("abort", async (ctx) => {
    const conv = await runtime.conversationForUser(ctx.phoenixAccess!);
    await runtime.abort(conv.id);
    await ctx.reply("Aborted active run.");
  });

  command("reset", async (ctx) => {
    const conv = await runtime.conversationForUser(ctx.phoenixAccess!);
    const handoff = ctx.match?.trim() || undefined;
    await runtime.reset(handoff, conv.id);
    await ctx.reply(handoff ? "Context reset with handoff note." : "Context reset.");
  });

  command("compact", async (ctx) => {
    const conv = await runtime.conversationForUser(ctx.phoenixAccess!);
    const instructions = ctx.match?.trim() || undefined;
    await ctx.replyWithChatAction("typing");
    const result = await runtime.compact(instructions, conv.id);
    // A compaction summary is model output and can quote file contents.
    await replyRedacted(ctx, result);
  });

  command("steer", (ctx) => {
    const text = ctx.match?.trim();
    if (!text)
      return ctx
        .reply("Usage: /steer <message to inject into the current run>")
        .then(() => undefined);
    persistInput(ctx, text, "steer");
  });

  command("usage", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    if (!runtime.getUsage) {
      await ctx.reply("Usage tracking is not available.");
      return;
    }
    const usage = await runtime.getUsage();
    const modelLines = Object.entries(usage.models).map(
      ([key, val]) =>
        `• ${key}: ${(val.totalTokens ?? 0).toLocaleString()} tok ($${(val.cost?.total ?? 0).toFixed(4)})`,
    );
    const lines = [
      `📊 Session Usage (active tasks: ${usage.activeTasks})`,
      `Total tokens: ${usage.totals.totalTokens.toLocaleString()} (in=${usage.totals.input.toLocaleString()}, out=${usage.totals.output.toLocaleString()}, cacheR=${usage.totals.cacheRead.toLocaleString()})`,
      `Estimated cost: $${usage.totals.costUsd.toFixed(4)}`,
      ...(modelLines.length > 0 ? ["", "By model:", ...modelLines] : []),
    ];
    await sendChunked((chunk) => ctx.reply(chunk), lines.join("\n"));
  });

  command("backup", async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    const arg = (ctx.match ?? "").trim().toLowerCase();
    if (arg === "now" || arg === "create") {
      if (!runtime.createBackup) {
        await ctx.reply("SQLite backup is not available.");
        return;
      }
      try {
        const entry = await runtime.createBackup();
        await ctx.reply(
          `✅ Created SQLite backup: ${entry.name} (${Math.round(entry.sizeBytes / 1024)} KiB)`,
        );
      } catch (err) {
        await replyRedacted(
          ctx,
          `❌ Backup failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    const backups = runtime.listBackups?.() ?? [];
    if (backups.length === 0) {
      await ctx.reply("No SQLite backups yet.\nCreate one now with: /backup now");
      return;
    }
    const lines = [
      "💾 SQLite Backups:",
      ...backups.slice(0, 10).map((b) => `• ${b.name} (${Math.round(b.sizeBytes / 1024)} KiB)`),
      "",
      "Create a snapshot now with: /backup now",
    ];
    await sendChunked((chunk) => ctx.reply(chunk), lines.join("\n"));
  });

  bot.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data;
    const match = /^ap:([a-f0-9]+):(y|n)$/.exec(data);
    if (!match) {
      await ctx.answerCallbackQuery({ text: "Unknown action." });
      return;
    }
    if (ctx.phoenixAccess?.role !== "owner") {
      await ctx.answerCallbackQuery({
        text: "⛔ Only the owner can approve or deny tool calls.",
        show_alert: true,
      });
      return;
    }
    const requestId = match[1]!;
    const allow = match[2] === "y";
    const result = await runtime.resolveApproval?.(requestId, allow, String(ctx.from.id));
    if (!result || !result.ok) {
      await ctx.answerCallbackQuery({
        text: `Approval already resolved or expired (${result?.status ?? "unavailable"}).`,
      });
      return;
    }
    const label = allow ? "✅ Approved" : "❌ Denied";
    await ctx.answerCallbackQuery({ text: `${label} tool call.` });
    await ctx
      .editMessageText(`${label} by owner:\n${result.summary ?? requestId}`, {
        reply_markup: undefined,
      })
      .catch(() => undefined);
  });

  const inFlight = new Set<string>();
  const activeSends = new Set<Promise<void>>();
  const retryAt = new Map<string, number>();
  let deliveryTimer: NodeJS.Timeout | undefined;
  let startPromise: Promise<void> | undefined;
  let stopping = false;

  function persistInput(ctx: PhoenixContext, text: string, whenBusy: TelegramInput["whenBusy"]) {
    if (!ctx.chat || !ctx.message || !ctx.phoenixAccess || stopping) return;
    const chatId = ctx.chat.id;
    try {
      queue.enqueueInput({
        id: `tg:${chatId}:${ctx.message.message_id}`,
        chatId,
        userId: ctx.phoenixAccess.userId,
        text,
        whenBusy,
      });
    } catch (error) {
      // Fail polling before grammY advances its offset past an input we could not store.
      throw new TelegramInputPersistenceError("Unable to persist Telegram input", { cause: error });
    }
    if (deliveryTimer !== undefined) drain();
  }

  bot.on("message:text", (ctx) => {
    const text = ctx.message.text.trim();
    if (text.startsWith("/")) {
      // #121: an unknown slash command used to be dropped without any reply.
      void ctx.reply("Unknown command. Try /help.").catch(() => undefined);
      return;
    }
    if (text) persistInput(ctx, text, "followUp");
  });

  async function generateReply(input: TelegramInput, initialProgressId: number | null) {
    const { chatId, id } = input;
    let progressId = initialProgressId;
    let lastProgressSentAt = 0;
    let lastProgressText = "";
    let progressChain = Promise.resolve();
    const settings = runtime.configStore.get().telegram;
    const throttleMs = Math.max(0, settings?.progressThrottleMs ?? 1_500);
    const type = () => {
      if (!stopping) void bot.api.sendChatAction(chatId, "typing").catch(() => undefined);
    };
    const typingTimer = setInterval(type, 4_000);
    type();

    // #121: the old throttle only applied after the first sendMessage had returned. While that
    // initial send was in flight every status update queued another unthrottled send, and the
    // last update could be dropped entirely. One slot, one in-flight send, and a trailing-edge
    // flush: the newest text always gets a chance to land, but never more than one at a time.
    let progressPending: string | null = null;
    let progressSending = false;
    let progressTimer: NodeJS.Timeout | null = null;

    const flushProgress = (): void => {
      if (progressTimer !== null) {
        clearTimeout(progressTimer);
        progressTimer = null;
      }
      if (stopping || progressSending || progressPending === null) return;
      // The first message is not throttled (there is nothing to rate-limit yet); edits are.
      const wait =
        progressId === null ? 0 : Math.max(0, lastProgressSentAt + throttleMs - Date.now());
      if (wait > 0) {
        progressTimer = setTimeout(() => {
          progressTimer = null;
          flushProgress();
        }, wait);
        progressTimer.unref();
        return;
      }
      const safeText = progressPending;
      progressPending = null;
      lastProgressSentAt = Date.now();
      progressSending = true;
      progressChain = progressChain
        .then(async () => {
          if (stopping) return;
          try {
            if (progressId === null) {
              const sent = await bot.api.sendMessage(chatId, safeText);
              if (stopping) return;
              progressId = sent.message_id;
              queue.saveProgress(id, progressId);
            } else {
              await bot.api.editMessageText(chatId, progressId, safeText);
            }
          } catch {
            // Live status is best-effort. The durable final reply still runs.
          }
        })
        .finally(() => {
          progressSending = false;
          // Trailing edge: text queued while the send was in flight is not lost.
          if (!stopping) flushProgress();
        });
    };

    const onProgress = (statusText: string) => {
      if (stopping) return;
      const safeText = redactAndClamp(statusText, LIVE_MESSAGE_MAX_CHARS);
      if (safeText === lastProgressText && progressPending === null) return;
      lastProgressText = safeText;
      progressPending = safeText;
      flushProgress();
    };

    let answer: string;
    try {
      const access = runtime.resolveTelegramUser(input.userId);
      if (!access.allowed) {
        answer = "This request was canceled because your access changed.";
      } else {
        const conversation = await runtime.conversationForUser(access);
        if (stopping) return undefined;
        answer = await runtime.prompt(input.text, {
          requestId: id,
          conversationId: conversation.id,
          whenBusy: input.whenBusy,
          onProgress:
            input.whenBusy === "followUp" && (settings?.liveProgress ?? true)
              ? onProgress
              : undefined,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      answer = redactAndClamp(`⏹ Failed: ${message}`, LIVE_MESSAGE_MAX_CHARS);
    } finally {
      clearInterval(typingTimer);
    }

    if (progressTimer !== null) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
    progressPending = null;
    await progressChain;
    if (stopping) return undefined;
    const chunks = splitTelegramMessage(redactText(answer));
    queue.saveReply(id, chunks);
    return { chunks, progressId };
  }

  async function deliver(item: ReturnType<TelegramDeliveryQueue["pending"]>[number]) {
    const reply = item.input === null ? item : await generateReply(item.input, item.progressId);
    if (!reply?.chunks) return;

    for (let index = item.nextChunk; index < reply.chunks.length; index++) {
      if (stopping) return;
      const chunk = reply.chunks[index]!;
      const send = (async () => {
        if (index === 0 && reply.progressId !== null) {
          try {
            await bot.api.editMessageText(item.chatId, reply.progressId, chunk);
          } catch (error) {
            if (!(error instanceof GrammyError) || error.error_code !== 400) throw error;
            // Repeating a confirmed edit is safe. Fall back to a new message if the
            // old progress message was removed or can no longer be edited.
            if (!error.description.includes("message is not modified")) {
              await bot.api.sendMessage(item.chatId, chunk);
            }
          }
        } else {
          await bot.api.sendMessage(item.chatId, chunk);
        }
        queue.confirmChunk(item.id, index);
      })();
      activeSends.add(send);
      try {
        await send;
      } finally {
        activeSends.delete(send);
      }
    }
  }

  function drain() {
    if (stopping) return;
    // #116: completed receipts used to be kept forever. One bounded pass per poll (1/s) drains a
    // backlog without ever letting the delete grow into the stall it replaces.
    try {
      queue.pruneCompleted();
    } catch (error) {
      console.error(
        `[pi-phoenix] Telegram receipt pruning failed: ${redactText(error instanceof Error ? error.message : String(error))}`,
      );
    }
    for (const item of queue.pending()) {
      if (inFlight.has(item.id) || (retryAt.get(item.id) ?? 0) > Date.now()) continue;
      inFlight.add(item.id);
      void deliver(item)
        .then(() => retryAt.delete(item.id))
        .catch((error: unknown) => {
          const retryAfter =
            error instanceof GrammyError ? error.parameters.retry_after : undefined;
          retryAt.set(item.id, Date.now() + Math.max(5, retryAfter ?? 0) * 1_000);
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[pi-phoenix] Telegram delivery pending: ${redactText(message)}`);
        })
        .finally(() => inFlight.delete(item.id));
    }
  }

  bot.catch((err) => {
    if (err.error instanceof TelegramInputPersistenceError) throw err.error;
    console.error("[pi-phoenix] Telegram bot error:", redactText(errorText(err.error)));
  });

  return {
    bot,
    registeredCommands: () => [...registeredCommands].toSorted(),
    async start() {
      await bot.init();
      // Phone ☰ menu. Failures are cosmetic: never block startup on it.
      await bot.api
        .setMyCommands(
          TELEGRAM_COMMAND_GROUPS.flatMap((group) => group.commands).map(([name, description]) => ({
            command: name,
            description: description.length > 120 ? `${description.slice(0, 117)}…` : description,
          })),
        )
        .catch((err: unknown) => {
          console.error("[pi-phoenix] setMyCommands failed:", redactText(errorText(err)));
        });
      startPromise = bot
        .start({
          drop_pending_updates: false,
          onStart: (botInfo) => {
            console.log(`[pi-phoenix] Telegram polling active as @${botInfo.username}`);
          },
        })
        .catch(onPollingError);
      deliveryTimer = setInterval(drain, 1_000);
      deliveryTimer.unref();
      drain();
    },
    async stop() {
      stopping = true;
      clearInterval(deliveryTimer);
      try {
        await bot.stop();
        await startPromise;
      } finally {
        // Keep the database open for confirmed sends, without waiting on model turns.
        await Promise.allSettled(activeSends);
      }
    },
    async sendOwnerMessage(text: string) {
      await sendChunked((chunk) => bot.api.sendMessage(config.allowedTelegramUserId, chunk), text);
    },
    async sendApprovalPrompt(request: ApprovalPromptPayload) {
      const keyboard = new InlineKeyboard()
        .text("✅ Approve", `ap:${request.requestId}:y`)
        .text("❌ Deny", `ap:${request.requestId}:n`);
      const secondsLeft = Math.max(1, Math.round((request.expiresAt - Date.now()) / 1_000));
      await bot.api.sendMessage(
        config.allowedTelegramUserId,
        [
          `🔐 Approval required for tool "${request.toolName}":`,
          redactAndClamp(request.summary, LIVE_MESSAGE_MAX_CHARS),
          "",
          `Expires in ~${secondsLeft}s (auto-denied on timeout).`,
        ].join("\n"),
        { reply_markup: keyboard },
      );
    },
  };
}
