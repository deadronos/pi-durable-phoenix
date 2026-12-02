import { type ChildProcess, spawn } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
// The credential resolver and audit writer live in core's node-only surface, so the supervisor can
// share the agent's one implementation (#131/#132) without dragging agent code into its boot path —
// see `core/src/node.ts` and docs/agents/architecture.md.
import {
  appendAuthAuditEvent,
  fingerprintOpenCodeKey,
  getOpenCodeAuthPath,
  getPiAuthPath,
  readKeyFromStore,
  removeKeyEntries,
  resolveOpenCodeKey,
  storeHasProviderKeys,
  summarizeOpenCodeKey,
  type OpenCodeKeySource,
  type OpenCodeStoreRemoval,
} from "../../core/src/node.ts";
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

const CLI_CACHE_TTL_MS = 60_000;

/**
 * The two pieces of mutable state this module used to keep as module-level singletons — the PATH
 * probe cache and the running `opencode auth` child — now live in one instance (#122). Process-wide
 * state leaked across tests: a cached "CLI is present" answer from one test decided the next one's
 * result, and a child started by one test was still "running" for every later test in the process.
 *
 * {@link createOpenCodeAuthRuntime} is the seam: a caller that wants isolation (a test, or a second
 * dashboard in the same process) creates its own. The instance below is the dashboard's.
 */
export interface OpenCodeAuthRuntime {
  /** PATH probe, cached for {@link CLI_CACHE_TTL_MS} per instance. */
  isCliAvailable(): boolean;
  /** Start `opencode auth <subcommand>`, refusing while this instance's previous child still runs. */
  startCli(
    subcommand: "login" | "list",
    onLine: (line: string) => void,
  ): { started: boolean; statusCode?: number; error?: string };
}

export function createOpenCodeAuthRuntime(
  options: { env?: NodeJS.ProcessEnv; now?: () => number } = {},
): OpenCodeAuthRuntime {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  let cachedCliAvailable: { value: boolean; checkedAt: number } | undefined;
  let activeCliChild: ChildProcess | undefined;

  function isCliAvailable(): boolean {
    const checkedAt = now();
    if (
      cachedCliAvailable !== undefined &&
      checkedAt - cachedCliAvailable.checkedAt < CLI_CACHE_TTL_MS
    ) {
      return cachedCliAvailable.value;
    }
    const pathDirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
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
    cachedCliAvailable = { value: available, checkedAt };
    return available;
  }

  function startCli(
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

    if (!isCliAvailable()) {
      return {
        started: false,
        statusCode: 400,
        error:
          "The `opencode` CLI is not installed in this container. Either paste your OpenCode API key above, or install it via `curl -fsSL https://opencode.ai/install | bash`.",
      };
    }

    const child = spawn("opencode", ["auth", subcommand], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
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

  return { isCliAvailable, startCli };
}

/** The dashboard's process-wide instance; a test that needs isolation calls the factory instead. */
export const openCodeAuth = createOpenCodeAuthRuntime();

export function isOpenCodeCliAvailable(): boolean {
  return openCodeAuth.isCliAvailable();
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

/**
 * #142: the live credential store was emptied to `{}` by a probe that resolved the **real** paths —
 * and `{}` is indistinguishable from an operator clearing the key, so it looked deliberate and
 * produced no failure until the fallback store was also gone.
 *
 * Two rules, both enforced here rather than at each entry point, so no future caller can forget one:
 *
 * 1. **A test process may not write a real store.** `node:test` sets `NODE_TEST_CONTEXT` (verified on
 *    Node 24: absent under `node -e`, `child-v8` inside a test file), so a write from test code is
 *    refused unless the resolved path is under `os.tmpdir()`. The committed tests already build
 *    such an `env`; this catches the caller that forgets to.
 * 2. **A real store write must be declared.** `NODE_TEST_CONTEXT` cannot see a plain `node -e` or
 *    script probe — the shape the incident most likely had — so writing outside `os.tmpdir()` also
 *    requires `allowRealStore: true`, which only the dashboard handler passes.
 *
 * The temporary-directory check is the escape hatch: it is the documented sandbox (#142 Part 3), and
 * a probe that points `HOME`/`XDG_DATA_HOME`/`PHOENIX_OPENCODE_AUTH_PATH` at a scratch dir keeps
 * working without any flag.
 */
const TEST_CONTEXT_VAR = "NODE_TEST_CONTEXT";

/** `realpath` that tolerates a path whose tail does not exist yet (the writer creates it). */
function canonicalDir(dirPath: string): string {
  let candidate = dirPath;
  for (;;) {
    try {
      return realpathSync(candidate);
    } catch {
      const parent = dirname(candidate);
      if (parent === candidate) return candidate;
      candidate = parent;
    }
  }
}

/** True when `targetPath` resolves inside the OS temp dir (the only automatic sandbox). */
function isUnderTempDir(targetPath: string): boolean {
  const root = canonicalDir(tmpdir());
  const resolved = join(canonicalDir(dirname(targetPath)), basename(targetPath));
  const rel = relative(root, resolved);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export interface StoreWriteGuardOptions {
  /** Granted by the dashboard handler; never by a probe or a test. See #142. */
  allowRealStore?: boolean;
}

export function assertWritableStorePath(
  authFilePath: string,
  env: NodeJS.ProcessEnv = process.env,
  options: StoreWriteGuardOptions = {},
): void {
  if (isUnderTempDir(authFilePath)) return;

  // Union on purpose: a caller that builds a partial `env` (the shape that caused the accident)
  // must not be able to hide the marker by omitting it. Deliberately *not* overridable by
  // `allowRealStore` — a test process has no business emptying the live store at any time.
  const testContext = (env[TEST_CONTEXT_VAR] ?? process.env[TEST_CONTEXT_VAR] ?? "").trim();
  if (testContext.length > 0) {
    throw new Error(
      `Refusing to write the OpenCode credential store ${authFilePath} from a test process ` +
        `(${TEST_CONTEXT_VAR}=${testContext}). Pass an \`env\` whose HOME/XDG_DATA_HOME ` +
        `(or PHOENIX_OPENCODE_AUTH_PATH) points under ${tmpdir()} — see ` +
        `docs/agents/deploy-and-runtime.md.`,
    );
  }

  if (options.allowRealStore !== true) {
    throw new Error(
      `Refusing to write the OpenCode credential store ${authFilePath}: no caller declared it. ` +
        `Pass \`allowRealStore: true\` from the dashboard handler, or point ` +
        `HOME/XDG_DATA_HOME at ${tmpdir()} (#142).`,
    );
  }
}

export interface AuthFileWriteOptions extends StoreWriteGuardOptions {
  env?: NodeJS.ProcessEnv;
  /** Where the audit line goes; omitted only by callers with no runtime data dir (tests). */
  dataDir?: string;
  /** `clear` is the dashboard's deliberate disconnect and has its own audit event. */
  reason?: "set" | "clear";
  /** Injectable so a test can assert the warning without writing to the real stderr. */
  warn?: (message: string) => void;
  previousFingerprint?: string | null;
}

/**
 * The one writer for `auth.json`.
 *
 * Exported (`@internal`) so a test can prove the guard is **not** bypassed by calling the writer
 * directly — the property that matters, because a guard that only covers two public entry points is
 * one refactor away from being decorative (#142).
 *
 * #142 Part 2: a write that leaves no provider entries is either a deliberate clear (loud already)
 * or an accident (silent before this). It warns either way and, when it is *not* a clear, records an
 * audit event with a `null` fingerprint so the trail shows a store emptied by something other than
 * the dashboard's disconnect path.
 */
export function writeAuthFileAtomic(
  authFilePath: string,
  store: Record<string, unknown>,
  options: AuthFileWriteOptions = {},
): void {
  assertWritableStorePath(authFilePath, options.env ?? process.env, options);

  const emptied = !storeHasProviderKeys(store);
  mkdirSync(dirname(authFilePath), { recursive: true });
  const tmpPath = `${authFilePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, authFilePath);

  if (!emptied) return;

  const reason = options.reason ?? "set";
  const warn = options.warn ?? ((message: string) => console.warn(message));
  warn(
    `[watchdog] Wrote ${authFilePath} with no provider credential entries \u2014 ` +
      (reason === "clear"
        ? "a deliberate clear (it has its own audit event)."
        : "unexpected: no clear was requested (#142)."),
  );
  if (reason === "clear" || options.dataDir === undefined) return;

  appendAuthAuditEvent(options.dataDir, {
    timestamp: new Date().toISOString(),
    type: "auth",
    action: "set",
    // Not `dashboard`: the dashboard did not do this, and an audit line that says it did is the
    // same class of lie as #140 P1-2's mis-attributed fingerprint.
    actor: "probe",
    provider: "opencode-go",
    source: null,
    fingerprint: null,
    previousFingerprint: options.previousFingerprint ?? null,
    result: { configured: false, state: "unconfigured" },
    pid: process.pid,
  });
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
  /**
   * Granted only by the dashboard handler: without it a write outside `os.tmpdir()` is refused
   * (#142). A probe that forgets an `env` therefore throws instead of rewriting the live store.
   */
  allowRealStore?: boolean;
  /** Test seam for the "emptied store" warning; defaults to `console.warn`. */
  warn?: (message: string) => void;
}): OpenCodeAuthStatus {
  const env = options.env ?? process.env;
  const authFilePath = getOpenCodeAuthPath(env);
  // Fail before any side effect (the model-config writes below are state too), and before the
  // audit event, so a refused write leaves no trail claiming something happened.
  assertWritableStorePath(authFilePath, env, { allowRealStore: options.allowRealStore });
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
    writeAuthFileAtomic(authFilePath, existing, {
      env,
      dataDir: options.dataDir,
      reason: "set",
      previousFingerprint,
      ...(options.allowRealStore === true ? { allowRealStore: true } : {}),
      ...(options.warn === undefined ? {} : { warn: options.warn }),
    });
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
  options: {
    restartRequested?: boolean;
    where?: AuthEventContext;
    /** See `saveOpenCodeAuth`: only the dashboard handler passes this (#142). */
    allowRealStore?: boolean;
    warn?: (message: string) => void;
  } = {},
): OpenCodeAuthStatus {
  const authFilePath = getOpenCodeAuthPath(env);
  assertWritableStorePath(authFilePath, env, { allowRealStore: options.allowRealStore });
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
      writeAuthFileAtomic(authFilePath, cleared.store, {
        env,
        dataDir,
        reason: "clear",
        previousFingerprint,
        ...(options.allowRealStore === true ? { allowRealStore: true } : {}),
        ...(options.warn === undefined ? {} : { warn: options.warn }),
      });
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

/** Delegates to the process-wide runtime; see {@link createOpenCodeAuthRuntime} for isolation. */
export function startOpenCodeAuthCli(
  subcommand: "login" | "list",
  onLine: (line: string) => void,
): { started: boolean; statusCode?: number; error?: string } {
  return openCodeAuth.startCli(subcommand, onLine);
}
