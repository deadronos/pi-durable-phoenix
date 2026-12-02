import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { appendAuthAuditEvent } from "./auth-audit.ts";
import { readJsonIfExists, type SlotName } from "./ipc.ts";
import {
  hydrateOpenCodeKey,
  type OpenCodeAuthSummary,
  type OpenCodeKeyResolution,
  summarizeOpenCodeKey,
} from "./opencode-credentials.ts";

export interface AgentConfig {
  telegramBotToken: string;
  allowedTelegramUserId: number;
  provider: string;
  modelId: string;
  dataDir: string;
  liveDir: string;
  stagingDir: string;
  workspaceDir?: string;
  brokerDir?: string;
  slot: SlotName;
  generation: number;
  heartbeatIntervalMs: number;
  headless: boolean;
  /**
   * Boot-time `opencode-go` credential resolution (#131): which store won, plus a fingerprint and
   * the warnings. Non-secret, so `/status` can show it. Absent on hand-built test configs.
   */
  openCodeAuth?: OpenCodeAuthSummary;
}

function parseSlot(raw: string | undefined): SlotName {
  return raw === "green" ? "green" : "blue";
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

interface ModelConfigOverride {
  provider?: string;
  modelId?: string;
}

/**
 * Boot-time credential resolution (#131). Hydrating into `process.env` is what pi-ai reads, and it
 * happens once per process — which is why the dashboard's save path restarts the slot (`restart:
 * true`) and why the audit record says so. A key that appears in a store later does not reach the
 * running process until then.
 */
function reportOpenCodeAuth(
  resolution: OpenCodeKeyResolution,
  summary: OpenCodeAuthSummary,
  dataDir: string,
  where: { slot: SlotName; generation: number },
): void {
  const warnings = summary.warnings;
  if (warnings.length > 0) {
    for (const warning of warnings) console.warn(`[pi-phoenix] OpenCode auth: ${warning}`);
  } else {
    console.log(
      `[pi-phoenix] OpenCode auth: ${summary.source ?? "unknown"} (${summary.fingerprint ?? "no fingerprint"})`,
    );
  }

  const base = {
    type: "auth" as const,
    actor: "agent-boot",
    provider: "opencode-go",
    source: summary.source,
    fingerprint: summary.fingerprint,
    checked: summary.checked,
    result: {
      configured: summary.configured,
      state: summary.configured ? ("configured" as const) : ("unconfigured" as const),
    },
    slot: where.slot,
    generation: where.generation,
    pid: process.pid,
  };
  appendAuthAuditEvent(dataDir, {
    ...base,
    timestamp: summary.resolvedAt,
    action: "resolve",
  });
  if (resolution.disagreement !== null) {
    appendAuthAuditEvent(dataDir, {
      ...base,
      timestamp: summary.resolvedAt,
      action: "disagree",
      disagreement: resolution.disagreement,
    });
  }
}

export function loadAgentConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const envFile = resolve(process.cwd(), ".env");
  const rootEnvFile = resolve(process.cwd(), "../../.env");
  if (existsSync(envFile)) {
    process.loadEnvFile(envFile);
  } else if (existsSync(rootEnvFile)) {
    process.loadEnvFile(rootEnvFile);
  }

  const headless = env.PHOENIX_HEADLESS === "1";
  const telegramBotToken = env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
  const allowedRaw = env.ALLOWED_TELEGRAM_USER_ID?.trim() ?? "";
  const allowedTelegramUserId = Number.parseInt(allowedRaw, 10);

  if (!headless) {
    if (telegramBotToken === "") {
      throw new Error("Missing TELEGRAM_BOT_TOKEN environment variable.");
    }
    if (!Number.isSafeInteger(allowedTelegramUserId) || allowedTelegramUserId <= 0) {
      throw new Error(
        "Missing or invalid ALLOWED_TELEGRAM_USER_ID environment variable (must be a positive integer).",
      );
    }
  }

  const liveDir = resolve(env.PHOENIX_LIVE_DIR ?? process.cwd());
  const dataDir = resolve(env.PHOENIX_DATA_DIR ?? resolve(liveDir, "../../runtime/data"));
  const stagingDir = resolve(env.PHOENIX_STAGING_DIR ?? liveDir);
  const workspaceDir = env.PHOENIX_WORKSPACE_DIR?.trim()
    ? resolve(env.PHOENIX_WORKSPACE_DIR.trim())
    : undefined;
  const brokerDir = env.PHOENIX_BROKER_DIR?.trim()
    ? resolve(env.PHOENIX_BROKER_DIR.trim())
    : resolve(dataDir, "../broker");

  const modelOverride = readJsonIfExists<ModelConfigOverride>(join(dataDir, "model-config.json"));
  const slot = parseSlot(env.PHOENIX_SLOT);
  const generation = parsePositiveInt(env.PHOENIX_GENERATION, 1);

  // #131: one resolver, three stores, env first. A missing key must not stop the boot — the
  // agent has to come up so `/status` and the dashboard can say why turns will fail.
  const resolution = hydrateOpenCodeKey(env);
  const openCodeAuth = summarizeOpenCodeKey(resolution, env);
  reportOpenCodeAuth(resolution, openCodeAuth, dataDir, { slot, generation });

  return {
    telegramBotToken,
    allowedTelegramUserId: Number.isSafeInteger(allowedTelegramUserId) ? allowedTelegramUserId : 0,
    provider: modelOverride?.provider?.trim() || env.PI_PROVIDER?.trim() || "anthropic",
    modelId: modelOverride?.modelId?.trim() || env.PI_MODEL_ID?.trim() || "claude-sonnet-4-5",
    dataDir,
    liveDir,
    stagingDir,
    workspaceDir,
    brokerDir,
    slot,
    generation,
    heartbeatIntervalMs: parsePositiveInt(env.PHOENIX_HEARTBEAT_INTERVAL_MS, 3_000),
    headless,
    openCodeAuth,
  };
}
