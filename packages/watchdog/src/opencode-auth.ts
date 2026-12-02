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
import { delimiter, dirname, join } from "node:path";
// The credential resolver lives in core and imports node builtins only, so the supervisor can
// share the agent's one implementation (#131) without dragging agent code into its boot path —
// see the boundary note in docs/agents/architecture.md.
import { appendAuthAuditEvent } from "../../core/src/auth-audit.ts";
import {
  fingerprintOpenCodeKey,
  getOpenCodeAuthPath,
  getPiAuthPath,
  readKeyFromStore,
  removeKeyEntries,
  resolveOpenCodeKey,
  summarizeOpenCodeKey,
  type OpenCodeKeySource,
  type OpenCodeStoreRemoval,
} from "../../core/src/opencode-credentials.ts";
import { readJsonIfExists, writeJsonAtomic } from "./state.ts";

export { getOpenCodeAuthPath };

export interface ModelConfigOverride {
  provider: string;
  modelId: string;
  updatedAt: number;
}

export interface OpenCodeAuthStatus {
  configured: boolean;
  /** Which store answered: `env`, Phoenix's `auth.json`, or the pi CLI's file (#131). */
  source: OpenCodeKeySource | null;
  /** `sha256:<8 hex> len:<n>` of the winning key — never the key itself. */
  fingerprint: string | null;
  /**
   * Whether **our** store holds a key, regardless of what wins precedence. `configured` can be true
   * for a key this dashboard cannot touch (env, pi store); this is the "can Disconnect do anything"
   * answer (#140). There is deliberately no masked key on the wire (P2-1): the fingerprint already
   * identifies the credential, and a mask was eight characters of the live key on an unauthenticated
   * surface.
   */
  storeConfigured: boolean;
  /** Entry names and fingerprints a clear removed; present on a clear response only (#140 P1-1). */
  removedEntries?: OpenCodeStoreRemoval[];
  authFilePath: string;
  piAuthFilePath: string;
  /** Every store consulted, in precedence order, with what it held. */
  checked: string[];
  /** Loud operator-facing notices: nothing configured, pi fallback, env precedence, disagreement. */
  warnings: string[];
  cliAvailable: boolean;
  modelConfig: ModelConfigOverride | null;
}

type OpenCodeAuthStore = Record<
  string,
  { type?: string; key?: string; apiKey?: string; access?: string } | undefined
>;

export function getModelConfigPath(dataDir: string): string {
  return join(dataDir, "model-config.json");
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
  const resolution = resolveOpenCodeKey(env);
  const summary = summarizeOpenCodeKey(resolution, env);
  const modelConfig = readJsonIfExists<ModelConfigOverride>(getModelConfigPath(dataDir)) ?? null;
  const authFilePath = getOpenCodeAuthPath(env);

  return {
    configured: summary.configured,
    source: summary.source,
    fingerprint: summary.fingerprint,
    // #140 P2-1: the masked key used to send the first and last four characters of the live key to
    // `GET /api/auth/opencode`, which has no auth by default. The fingerprint identifies the same
    // credential without carrying any of it, so the mask is gone rather than merely shortened.
    storeConfigured: readKeyFromStore(authFilePath).key !== null,
    authFilePath,
    piAuthFilePath: getPiAuthPath(env),
    checked: summary.checked,
    warnings: summary.warnings,
    cliAvailable: isOpenCodeCliAvailable(),
    modelConfig,
  };
}

/** Active slot and generation, stamped on a dashboard-recorded audit event. */
export interface AuthEventContext {
  slot: string;
  generation: number;
}

/**
 * Audit bookkeeping shared by the save and clear paths. Never throws (#132).
 *
 * `source`/`fingerprint` describe **the dashboard store**, the same place `previousFingerprint` is
 * read from — the pair has to be comparable, because the question an audit line answers after an
 * incident is "which key is on disk?" (#140 P1-2). When another store wins precedence (an env var,
 * the pi fallback) the key actually in force is recorded separately as
 * `effectiveSource`/`effectiveFingerprint`, and `result` stays the honest "is the provider
 * configured now". `result` is also why the resolution is still taken after the write.
 */
function auditAuthChange(options: {
  dataDir: string;
  env: NodeJS.ProcessEnv;
  action: "set" | "clear" | "model";
  previousFingerprint: string | null;
  entriesRemoved?: string[];
  model?: { provider: string; modelId: string };
  restartRequested: boolean;
  where?: AuthEventContext;
}): void {
  const resolution = resolveOpenCodeKey(options.env);
  const summary = summarizeOpenCodeKey(resolution, options.env);
  const stored = readKeyFromStore(getOpenCodeAuthPath(options.env));
  const storedFingerprint = stored.key === null ? null : fingerprintOpenCodeKey(stored.key);
  const shadowed = summary.fingerprint !== storedFingerprint;
  appendAuthAuditEvent(options.dataDir, {
    timestamp: new Date().toISOString(),
    type: "auth",
    action: options.action,
    actor: "dashboard",
    provider: "opencode-go",
    source: storedFingerprint === null ? null : "opencode-auth-json",
    fingerprint: storedFingerprint,
    previousFingerprint: options.previousFingerprint,
    ...(shadowed
      ? { effectiveSource: summary.source, effectiveFingerprint: summary.fingerprint }
      : {}),
    ...(options.entriesRemoved === undefined ? {} : { entriesRemoved: options.entriesRemoved }),
    result: {
      configured: summary.configured,
      state: summary.configured ? "configured" : "unconfigured",
    },
    restartRequested: options.restartRequested,
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.where === undefined
      ? {}
      : { slot: options.where.slot, generation: options.where.generation }),
    pid: process.pid,
  });
}

function writeAuthFileAtomic(authFilePath: string, store: Record<string, unknown>): void {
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
  /** `true` when the caller restarted the slot so the agent re-hydrates the new key (#131). */
  restartRequested?: boolean;
  /** Slot/generation the request came from, recorded on the audit event. */
  where?: AuthEventContext;
}): OpenCodeAuthStatus {
  const env = options.env ?? process.env;
  const authFilePath = getOpenCodeAuthPath(env);
  const before = resolveOpenCodeKey(env);
  const previousFingerprint =
    before.checkedStores.find((store) => store.store === "opencode-auth-json")?.fingerprint ?? null;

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

  if (options.apiKey !== undefined && options.apiKey.trim().length > 0) {
    auditAuthChange({
      dataDir: options.dataDir,
      env,
      action: "set",
      previousFingerprint,
      restartRequested: options.restartRequested === true,
      ...(options.where === undefined ? {} : { where: options.where }),
      ...(options.provider !== undefined && options.modelId !== undefined
        ? { model: { provider: options.provider.trim(), modelId: options.modelId.trim() } }
        : {}),
    });
  } else if (options.provider !== undefined && options.modelId !== undefined) {
    // Model-only change: still a durable record (#132 item 4).
    auditAuthChange({
      dataDir: options.dataDir,
      env,
      action: "model",
      previousFingerprint,
      restartRequested: options.restartRequested === true,
      ...(options.where === undefined ? {} : { where: options.where }),
      model: { provider: options.provider.trim(), modelId: options.modelId.trim() },
    });
  }

  return getOpenCodeAuthStatus(options.dataDir, env);
}

export function clearOpenCodeAuth(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { restartRequested?: boolean; where?: AuthEventContext } = {},
): OpenCodeAuthStatus {
  const authFilePath = getOpenCodeAuthPath(env);
  const before = resolveOpenCodeKey(env);
  const previousFingerprint =
    before.checkedStores.find((store) => store.store === "opencode-auth-json")?.fingerprint ?? null;
  let removed: OpenCodeStoreRemoval[] = [];
  if (existsSync(authFilePath)) {
    try {
      const existing = JSON.parse(readFileSync(authFilePath, "utf8")) as Record<string, unknown>;
      // #140 P1-1: remove every entry the resolver honours, not just the name this dashboard writes
      // (`opencode-go`). A store written by the opencode CLI uses the older `opencode` entry, and
      // deleting only one name turned "Disconnect" into a no-op that still answered 200 and told the
      // operator the credentials were gone.
      const cleared = removeKeyEntries(existing);
      removed = cleared.removed;
      writeAuthFileAtomic(authFilePath, cleared.store);
    } catch {
      // Malformed or unreadable store: the resolver already ignores it, so there is no key to
      // remove, and rewriting would drop the other providers' entries from the shared file.
    }
  }
  // #132: the clear must leave a durable trace even when there was nothing to remove — the
  // incident this comes from had no record at all, and a no-op clear is still an operator action.
  auditAuthChange({
    dataDir,
    env,
    action: "clear",
    previousFingerprint,
    entriesRemoved: removed.map((entry) => entry.entryKey),
    restartRequested: options.restartRequested === true,
    ...(options.where === undefined ? {} : { where: options.where }),
  });
  return { ...getOpenCodeAuthStatus(dataDir, env), removedEntries: removed };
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
