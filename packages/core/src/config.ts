import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readJsonIfExists, type SlotName } from "./ipc.ts";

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

type OpenCodeAuthStore = Record<
  string,
  { key?: string; apiKey?: string; access?: string } | undefined
>;

function hydrateOpenCodeKeyFromAuthJson(env: NodeJS.ProcessEnv): void {
  if (env.OPENCODE_API_KEY?.trim()) return;
  const authPath =
    env.PHOENIX_OPENCODE_AUTH_PATH?.trim() ||
    join(env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share"), "opencode", "auth.json");
  if (!existsSync(authPath)) return;
  try {
    const parsed = JSON.parse(readFileSync(authPath, "utf8")) as OpenCodeAuthStore;
    const entry = parsed["opencode-go"] ?? parsed.opencode;
    const key = entry?.key ?? entry?.apiKey ?? entry?.access;
    if (typeof key === "string" && key.trim().length > 0) {
      env.OPENCODE_API_KEY = key.trim();
    }
  } catch {
    // Ignore malformed auth.json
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

  hydrateOpenCodeKeyFromAuthJson(env);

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
    slot: parseSlot(env.PHOENIX_SLOT),
    generation: parsePositiveInt(env.PHOENIX_GENERATION, 1),
    heartbeatIntervalMs: parsePositiveInt(env.PHOENIX_HEARTBEAT_INTERVAL_MS, 3_000),
    headless,
  };
}
