import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
// The credential resolver and audit writer live in core's node-only surface, so the supervisor can
// share the agent's one implementation (#131/#132) without dragging agent code into its boot path —
// see `core/src/node.ts` and docs/agents/architecture.md.
import {
  appendAuthAuditEvent,
  fingerprintOpenCodeKey,
  getOpenCodeAuthPath,
  readKeyFromStore,
  removeKeyEntries,
  resolveOpenCodeKey,
  summarizeOpenCodeKey,
  storeHasProviderKeys,
  type OpenCodeStoreRemoval,
} from "../../core/src/node.ts";
import { readJsonIfExists, writeJsonAtomic } from "./state.ts";

export { getOpenCodeAuthPath } from "../../core/src/node.ts";
export {
  createOpenCodeAuthRuntime,
  isOpenCodeCliAvailable,
  openCodeAuth,
} from "./opencode-auth-cli.ts";
export type { OpenCodeAuthRuntime } from "./opencode-auth-cli.ts";
export { getModelConfigPath, getOpenCodeAuthStatus } from "./opencode-auth-status.ts";
export type { ModelConfigOverride, OpenCodeAuthStatus } from "./opencode-auth-status.ts";
import { getModelConfigPath, getOpenCodeAuthStatus } from "./opencode-auth-status.ts";
import type { ModelConfigOverride, OpenCodeAuthStatus } from "./opencode-auth-status.ts";
import { openCodeAuth } from "./opencode-auth-cli.ts";

type OpenCodeAuthStore = Record<
  string,
  { type?: string; key?: string; apiKey?: string; access?: string } | undefined
>;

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
