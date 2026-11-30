import { type ChildProcess, spawn } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { readJsonIfExists, writeJsonAtomic } from "./state.ts";

export interface ModelConfigOverride {
  provider: string;
  modelId: string;
  updatedAt: number;
}

export interface OpenCodeAuthStatus {
  configured: boolean;
  source: "env" | "opencode-auth-json" | null;
  maskedKey: string | null;
  authFilePath: string;
  cliAvailable: boolean;
  modelConfig: ModelConfigOverride | null;
}

type OpenCodeAuthStore = Record<
  string,
  { type?: string; key?: string; apiKey?: string; access?: string } | undefined
>;

export function getOpenCodeAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PHOENIX_OPENCODE_AUTH_PATH?.trim()) {
    return env.PHOENIX_OPENCODE_AUTH_PATH.trim();
  }
  const xdgDataHome = env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
  return join(xdgDataHome, "opencode", "auth.json");
}

export function getModelConfigPath(dataDir: string): string {
  return join(dataDir, "model-config.json");
}

export function maskSecret(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 8) return "••••••••";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

export function extractOpenCodeKeyFromFile(authFilePath: string): string | null {
  if (!existsSync(authFilePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(authFilePath, "utf8")) as OpenCodeAuthStore;
    const entry = parsed["opencode-go"] ?? parsed.opencode;
    const key = entry?.key ?? entry?.apiKey ?? entry?.access;
    return typeof key === "string" && key.trim().length > 0 ? key.trim() : null;
  } catch {
    return null;
  }
}

let cachedCliAvailable: { value: boolean; checkedAt: number } | undefined;
const CLI_CACHE_TTL_MS = 60_000;

export function isOpenCodeCliAvailable(): boolean {
  const now = Date.now();
  if (cachedCliAvailable !== undefined && now - cachedCliAvailable.checkedAt < CLI_CACHE_TTL_MS) {
    return cachedCliAvailable.value;
  }
  const pathDirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  let available = false;
  for (const dir of pathDirs) {
    const candidate = join(dir, "opencode");
    try {
      accessSync(candidate, constants.X_OK);
      available = true;
      break;
    } catch {
      // Not in this PATH directory
    }
  }
  cachedCliAvailable = { value: available, checkedAt: now };
  return available;
}

export function getOpenCodeAuthStatus(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): OpenCodeAuthStatus {
  const authFilePath = getOpenCodeAuthPath(env);
  const envKey = env.OPENCODE_API_KEY?.trim() ?? "";
  const fileKey = extractOpenCodeKeyFromFile(authFilePath);
  const modelConfig = readJsonIfExists<ModelConfigOverride>(getModelConfigPath(dataDir)) ?? null;

  if (envKey.length > 0) {
    return {
      configured: true,
      source: "env",
      maskedKey: maskSecret(envKey),
      authFilePath,
      cliAvailable: isOpenCodeCliAvailable(),
      modelConfig,
    };
  }

  if (fileKey !== null) {
    return {
      configured: true,
      source: "opencode-auth-json",
      maskedKey: maskSecret(fileKey),
      authFilePath,
      cliAvailable: isOpenCodeCliAvailable(),
      modelConfig,
    };
  }

  return {
    configured: false,
    source: null,
    maskedKey: null,
    authFilePath,
    cliAvailable: isOpenCodeCliAvailable(),
    modelConfig,
  };
}

function writeAuthFileAtomic(authFilePath: string, store: OpenCodeAuthStore): void {
  mkdirSync(dirname(authFilePath), { recursive: true });
  const tmpPath = `${authFilePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, authFilePath);
}

export function saveOpenCodeAuth(options: {
  dataDir: string;
  apiKey?: string;
  provider?: string;
  modelId?: string;
  env?: NodeJS.ProcessEnv;
}): OpenCodeAuthStatus {
  const env = options.env ?? process.env;
  const authFilePath = getOpenCodeAuthPath(env);

  if (options.apiKey !== undefined && options.apiKey.trim().length > 0) {
    let existing: OpenCodeAuthStore = {};
    if (existsSync(authFilePath)) {
      try {
        existing = JSON.parse(readFileSync(authFilePath, "utf8")) as OpenCodeAuthStore;
      } catch {
        existing = {};
      }
    }
    const cleanKey = options.apiKey.trim();
    existing["opencode-go"] = { type: "api", key: cleanKey };
    writeAuthFileAtomic(authFilePath, existing);
  }

  if (
    options.provider !== undefined &&
    options.provider.trim().length > 0 &&
    options.modelId !== undefined &&
    options.modelId.trim().length > 0
  ) {
    const override: ModelConfigOverride = {
      provider: options.provider.trim(),
      modelId: options.modelId.trim(),
      updatedAt: Date.now(),
    };
    writeJsonAtomic(getModelConfigPath(options.dataDir), override);

    const phoenixCfgPath = join(options.dataDir, "phoenix.config.json");
    const phoenixCfg = readJsonIfExists<Record<string, unknown>>(phoenixCfgPath);
    if (
      phoenixCfg !== undefined &&
      typeof phoenixCfg.model === "object" &&
      phoenixCfg.model !== null
    ) {
      writeJsonAtomic(phoenixCfgPath, {
        ...phoenixCfg,
        model: {
          ...(phoenixCfg.model as Record<string, unknown>),
          provider: override.provider,
          modelId: override.modelId,
        },
      });
    }
  }

  return getOpenCodeAuthStatus(options.dataDir, env);
}

export function clearOpenCodeAuth(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): OpenCodeAuthStatus {
  const authFilePath = getOpenCodeAuthPath(env);
  if (existsSync(authFilePath)) {
    try {
      const existing = JSON.parse(readFileSync(authFilePath, "utf8")) as OpenCodeAuthStore;
      delete existing["opencode-go"];
      writeAuthFileAtomic(authFilePath, existing);
    } catch {
      // Ignore malformed file
    }
  }
  return getOpenCodeAuthStatus(dataDir, env);
}

let activeCliChild: ChildProcess | undefined;

export function startOpenCodeAuthCli(
  subcommand: "login" | "list",
  onLine: (line: string) => void,
): { started: boolean; statusCode?: number; error?: string } {
  if (activeCliChild !== undefined && activeCliChild.exitCode === null) {
    return {
      started: false,
      statusCode: 409,
      error: "An `opencode auth` process is already running.",
    };
  }

  if (!isOpenCodeCliAvailable()) {
    return {
      started: false,
      statusCode: 400,
      error:
        "The `opencode` CLI is not installed in this container. Either paste your OpenCode API key above, or install it via `curl -fsSL https://opencode.ai/install | bash`.",
    };
  }

  const child = spawn("opencode", ["auth", subcommand], {
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });
  activeCliChild = child;

  const timeout = setTimeout(() => {
    if (activeCliChild === child && child.exitCode === null) {
      onLine("[opencode-auth] Timed out after 120s; terminating process.");
      child.kill("SIGKILL");
    }
  }, 120_000);
  timeout.unref();

  onLine(`[opencode-auth] Running: opencode auth ${subcommand}`);

  const forward = (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split(/\r?\n/)) {
      if (line.length > 0) onLine(`[opencode-auth] ${line}`);
    }
  };

  child.stdout?.on("data", forward);
  child.stderr?.on("data", forward);
  child.once("exit", (code) => {
    clearTimeout(timeout);
    if (activeCliChild === child) {
      activeCliChild = undefined;
    }
    onLine(`[opencode-auth] Process exited with code ${String(code)}.`);
  });

  return { started: true };
}
