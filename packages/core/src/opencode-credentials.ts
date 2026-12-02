/**
 * One resolver for the `opencode-go` API key (#131).
 *
 * Precedence is fixed by the owner and must not be re-litigated:
 *   1. `OPENCODE_API_KEY` — an **empty** value counts as absent
 *   2. `${XDG_DATA_HOME:-~/.local/share}/opencode/auth.json` (or `PHOENIX_OPENCODE_AUTH_PATH`) —
 *      the dashboard's store, i.e. *ours*
 *   3. `~/.pi/agent/auth.json` — the pi CLI's store, read as a **fallback only**
 *
 * Phoenix never writes the pi store: that file belongs to the pi CLI (`pi auth login`), and
 * "we should not manage pi". Reading it is the whole fix for
 * `pi auth check` saying `ready` while every agent turn says
 * `Provider is not configured: opencode-go`.
 *
 * This module imports node builtins only, so `packages/watchdog` may import it — the supervisor
 * has to boot and serve the dashboard when agent code is broken (see the boundary note in
 * `docs/agents/architecture.md`).
 *
 * Nothing here returns, logs or stores a key value. Everything that leaves the module carries a
 * fingerprint: `sha256:<8 hex> len:<n>`.
 *
 * **Every function here takes `env`** (`NodeJS.ProcessEnv`, default `process.env`), and that is the
 * only sandbox a caller needs: point `HOME` / `XDG_DATA_HOME` / `PHOENIX_OPENCODE_AUTH_PATH` (and
 * `PHOENIX_PI_AUTH_PATH` for the fallback store) at a temp directory and nothing real is touched.
 * The watchdog's writer enforces this rather than trusting it — a write outside `os.tmpdir()` from a
 * probe is refused (#142), because a caller that forgot `env` once emptied the live store.
 * See `docs/agents/deploy-and-runtime.md` → "Sandboxing credential code".
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The credential entry looked up in every `auth.json`; `opencode` is the older key name. */
const PROVIDER_ENTRY_KEYS = ["opencode-go", "opencode"] as const;

export const OPENCODE_KEY_ENV_VAR = "OPENCODE_API_KEY";

export type OpenCodeKeySource = "env" | "opencode-auth-json" | "pi-auth-json";

/** Why a store produced no key. `missing` = no file, `empty` = file/env without a key. */
export type OpenCodeStoreNote = "missing" | "malformed" | "empty";

export interface OpenCodeStoreCheck {
  store: OpenCodeKeySource;
  /** `OPENCODE_API_KEY` for the env store, the absolute path for a file store. */
  location: string;
  found: boolean;
  /** `sha256:… len:…` of the key in that store — never the key. */
  fingerprint: string | null;
  note?: OpenCodeStoreNote;
}

export interface OpenCodeKeyResolution {
  /** The winning key. Present only in-process, never serialised into a log or status line. */
  key: string | null;
  source: OpenCodeKeySource | null;
  fingerprint: string | null;
  /** Every store consulted, in precedence order, with what it yielded. */
  checkedStores: OpenCodeStoreCheck[];
  /** Both file stores hold a key and they differ — fingerprints only. */
  disagreement: { ours: string; pi: string } | null;
}

/** Non-secret projection of a resolution, safe for `/status`, the dashboard and the logs. */
export interface OpenCodeAuthSummary {
  configured: boolean;
  source: OpenCodeKeySource | null;
  fingerprint: string | null;
  /** Human labels of the consulted stores, in precedence order. */
  checked: string[];
  warnings: string[];
  /** The same warnings with a stable `code`, for callers that must not repeat one verbatim. */
  warningDetails: OpenCodeAuthWarning[];
  disagreement: { ours: string; pi: string } | null;
  /** When the process resolved (hydrated) this key — boot time for the agent. */
  resolvedAt: string;
}

type OpenCodeAuthStore = Record<
  string,
  { key?: string; apiKey?: string; access?: string } | undefined
>;

export interface StoreRead {
  key: string | null;
  note?: OpenCodeStoreNote;
}

/** One entry a clear removed from a store: the name, and a fingerprint of what it held. */
export interface OpenCodeStoreRemoval {
  /** `opencode-go`, or the older `opencode` name the opencode CLI writes. */
  entryKey: string;
  /** `sha256:<8 hex> len:<n>` of the removed value — never the value. */
  fingerprint: string | null;
}

export type OpenCodeAuthWarningCode =
  | "unconfigured"
  | "pi-fallback"
  | "disagreement"
  | "env-precedence";

export interface OpenCodeAuthWarning {
  /** Stable identifier, so a surface can pick the warnings it has not already said. */
  code: OpenCodeAuthWarningCode;
  /** The operator-facing prose; `openCodeAuthWarnings()` is exactly these messages. */
  message: string;
}

/** SHA-256 prefix plus key length. The only thing about a key that may leave the process. */
export function fingerprintOpenCodeKey(key: string): string {
  const digest = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 8);
  return `sha256:${digest} len:${key.length}`;
}

function homeDir(env: NodeJS.ProcessEnv): string {
  // `env.HOME` first so tests and slot preflight can point at a temp directory without touching
  // the real home (the pi store is `~/.pi/agent/auth.json`).
  return env.HOME?.trim() || homedir();
}

/** Our store: the dashboard writes here (`saveOpenCodeAuth`). */
export function getOpenCodeAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PHOENIX_OPENCODE_AUTH_PATH?.trim()) {
    return env.PHOENIX_OPENCODE_AUTH_PATH.trim();
  }
  const xdgDataHome = env.XDG_DATA_HOME?.trim() || join(homeDir(env), ".local", "share");
  return join(xdgDataHome, "opencode", "auth.json");
}

/** The pi CLI's store. Read-only, fallback only, never written by Phoenix. */
export function getPiAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PHOENIX_PI_AUTH_PATH?.trim()) {
    return env.PHOENIX_PI_AUTH_PATH.trim();
  }
  return join(homeDir(env), ".pi", "agent", "auth.json");
}

/** The value an `auth.json` entry carries, or `null`. The one place the field names are known. */
function keyOfEntry(entry: unknown): string | null {
  if (typeof entry !== "object" || entry === null) return null;
  const { key, apiKey, access } = entry as { key?: unknown; apiKey?: unknown; access?: unknown };
  const value = key ?? apiKey ?? access;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Reads one `auth.json` and returns its key plus why it yielded nothing. */
export function readKeyFromStore(authFilePath: string): StoreRead {
  if (!existsSync(authFilePath)) return { key: null, note: "missing" };
  let parsed: OpenCodeAuthStore;
  try {
    parsed = JSON.parse(readFileSync(authFilePath, "utf8")) as OpenCodeAuthStore;
  } catch {
    return { key: null, note: "malformed" };
  }
  for (const entryKey of PROVIDER_ENTRY_KEYS) {
    const key = keyOfEntry(parsed?.[entryKey]);
    if (key !== null) return { key };
  }
  return { key: null, note: "empty" };
}

/**
 * Removes **every** entry {@link readKeyFromStore} would honour, so a "clear" cannot miss a key
 * because it guessed one entry name (#140 P1-1). Pure: it takes the parsed store and returns a new
 * object, because writing the file (mode, atomic replace) belongs to the caller.
 *
 * An entry is removed even when it holds no readable value: "clear" means the entry is gone, and a
 * half-written credential entry is not worth keeping. Other entries (`github-copilot`, …) survive,
 * so clearing ours cannot log the operator out of another provider in the shared `auth.json`.
 */
export function removeKeyEntries(store: Record<string, unknown> | null | undefined): {
  store: Record<string, unknown>;
  removed: OpenCodeStoreRemoval[];
} {
  const next: Record<string, unknown> = { ...store };
  const removed: OpenCodeStoreRemoval[] = [];
  for (const entryKey of PROVIDER_ENTRY_KEYS) {
    if (!Object.hasOwn(next, entryKey)) continue;
    const key = keyOfEntry(next[entryKey]);
    removed.push({
      entryKey,
      fingerprint: key === null ? null : fingerprintOpenCodeKey(key),
    });
    delete next[entryKey];
  }
  return { store: next, removed };
}

/**
 * True when the store still holds an entry {@link readKeyFromStore} would look at. A write that
 * leaves this `false` has emptied the store — either a deliberate clear (which has its own audit
 * event) or the accident that prompted #142, and the two used to be indistinguishable.
 *
 * Deliberately lives here rather than in the watchdog: the entry names are this module's business
 * (#140 P1-1 was a clear that guessed one name), so a caller must not re-derive them.
 */
export function storeHasProviderKeys(store: Record<string, unknown> | null | undefined): boolean {
  return PROVIDER_ENTRY_KEYS.some((entryKey) => Object.hasOwn(store ?? {}, entryKey));
}

/** Back-compat wrapper: the key from one store, or `null`. Kept as the single parser. */
export function extractOpenCodeKeyFromFile(authFilePath: string): string | null {
  return readKeyFromStore(authFilePath).key;
}

/**
 * Resolves the key without touching the environment. Callers that want the agent to *use* the
 * result must go through {@link hydrateOpenCodeKey}.
 */
export function resolveOpenCodeKey(env: NodeJS.ProcessEnv = process.env): OpenCodeKeyResolution {
  const rawEnvKey = env[OPENCODE_KEY_ENV_VAR];
  const envKey = rawEnvKey?.trim() ?? "";
  const opencodePath = getOpenCodeAuthPath(env);
  const piPath = getPiAuthPath(env);
  const ours = readKeyFromStore(opencodePath);
  const pi = readKeyFromStore(piPath);

  const checkedStores: OpenCodeStoreCheck[] = [
    {
      store: "env",
      location: OPENCODE_KEY_ENV_VAR,
      found: envKey.length > 0,
      fingerprint: envKey.length > 0 ? fingerprintOpenCodeKey(envKey) : null,
      // "unset" and "set but empty" both mean absent, as they always have; say which it was.
      ...(envKey.length === 0
        ? { note: rawEnvKey === undefined ? ("missing" as const) : ("empty" as const) }
        : {}),
    },
    {
      store: "opencode-auth-json",
      location: opencodePath,
      found: ours.key !== null,
      fingerprint: ours.key === null ? null : fingerprintOpenCodeKey(ours.key),
      ...(ours.note === undefined ? {} : { note: ours.note }),
    },
    {
      store: "pi-auth-json",
      location: piPath,
      found: pi.key !== null,
      fingerprint: pi.key === null ? null : fingerprintOpenCodeKey(pi.key),
      ...(pi.note === undefined ? {} : { note: pi.note }),
    },
  ];

  const winner = checkedStores.find((store) => store.found);
  const winnerKey =
    winner === undefined
      ? null
      : winner.store === "env"
        ? envKey
        : winner.store === "opencode-auth-json"
          ? ours.key
          : pi.key;

  const disagreement =
    ours.key !== null && pi.key !== null && ours.key !== pi.key
      ? { ours: fingerprintOpenCodeKey(ours.key), pi: fingerprintOpenCodeKey(pi.key) }
      : null;

  return {
    key: winnerKey,
    source: winner?.store ?? null,
    fingerprint: winner?.fingerprint ?? null,
    checkedStores,
    disagreement,
  };
}

/**
 * Resolves and copies the key into `env.OPENCODE_API_KEY` (boot-scoped: the agent reads the env
 * var, pi-ai reads the env var). Returns the resolution as it was *before* hydration, so
 * `source` says where the key really came from instead of "env".
 */
export function hydrateOpenCodeKey(env: NodeJS.ProcessEnv = process.env): OpenCodeKeyResolution {
  const resolution = resolveOpenCodeKey(env);
  if (resolution.key !== null && (env[OPENCODE_KEY_ENV_VAR]?.trim() ?? "") === "") {
    env[OPENCODE_KEY_ENV_VAR] = resolution.key;
  }
  return resolution;
}

/** `~/.local/share/opencode/auth.json` → `~/.local/share/opencode/auth.json` with home shortened. */
function abbreviateHome(path: string, env: NodeJS.ProcessEnv): string {
  const home = homeDir(env);
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

/** Where one store lives, home-shortened: the disagreement warning names both paths (#140 P2-3). */
export function describeStoreLocation(
  resolution: OpenCodeKeyResolution,
  store: OpenCodeKeySource,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const check = resolution.checkedStores.find((candidate) => candidate.store === store);
  if (check === undefined) return store;
  return check.store === "env" ? check.location : abbreviateHome(check.location, env);
}

/** Store labels for the boot log, the audit trail and `/status`. */
export function describeCheckedStores(
  resolution: OpenCodeKeyResolution,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return resolution.checkedStores.map((store) => {
    const where = store.store === "env" ? store.location : abbreviateHome(store.location, env);
    const state = store.found ? (store.fingerprint ?? "found") : (store.note ?? "missing");
    return `${where} (${state})`;
  });
}

/**
 * Everything an operator needs when something is wrong, with a stable code per warning so a surface
 * can print the ones it has not already said (#140 P2-3). Empty array = healthy.
 * This is the "loud, visible notice" from #131: a missing key must not be silent.
 */
export function openCodeAuthWarningDetails(
  resolution: OpenCodeKeyResolution,
  env: NodeJS.ProcessEnv = process.env,
): OpenCodeAuthWarning[] {
  const warnings: OpenCodeAuthWarning[] = [];
  if (resolution.source === null) {
    warnings.push({
      code: "unconfigured",
      message: `No OpenCode credential is configured — checked ${describeCheckedStores(resolution, env).join(", ")}. Model requests will fail with "Provider is not configured".`,
    });
  }
  if (resolution.source === "pi-auth-json") {
    warnings.push({
      code: "pi-fallback",
      message:
        "The key comes from the pi CLI store (~/.pi/agent/auth.json), used as a fallback. The dashboard cannot see or change it; save a key in the dashboard to switch to Phoenix's own store.",
    });
  }
  if (resolution.disagreement !== null) {
    const ours = describeStoreLocation(resolution, "opencode-auth-json", env);
    const pi = describeStoreLocation(resolution, "pi-auth-json", env);
    warnings.push({
      code: "disagreement",
      message: `Two credential stores hold different keys: ${ours} has ${resolution.disagreement.ours}, ${pi} has ${resolution.disagreement.pi}. ${ours} wins; the pi store is left untouched.`,
    });
  }
  const fileStoreFound = resolution.checkedStores.some(
    (store) => store.store !== "env" && store.found,
  );
  if (resolution.source === "env" && fileStoreFound) {
    warnings.push({
      code: "env-precedence",
      message:
        "OPENCODE_API_KEY is set in the environment and takes precedence over the stored key; re-saving through the dashboard has no effect until that variable is unset.",
    });
  }
  return warnings;
}

/** The warning messages alone, in order — the shape every log line and status body already uses. */
export function openCodeAuthWarnings(
  resolution: OpenCodeKeyResolution,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return openCodeAuthWarningDetails(resolution, env).map((warning) => warning.message);
}

export function summarizeOpenCodeKey(
  resolution: OpenCodeKeyResolution,
  env: NodeJS.ProcessEnv = process.env,
): OpenCodeAuthSummary {
  const warningDetails = openCodeAuthWarningDetails(resolution, env);
  return {
    configured: resolution.key !== null,
    source: resolution.source,
    fingerprint: resolution.fingerprint,
    checked: describeCheckedStores(resolution, env),
    warnings: warningDetails.map((warning) => warning.message),
    warningDetails,
    disagreement: resolution.disagreement,
    resolvedAt: new Date().toISOString(),
  };
}

/** One line for `/status`; the fingerprint, never the key. */
export function describeOpenCodeAuth(summary: OpenCodeAuthSummary): string {
  if (!summary.configured) {
    return `OpenCode auth: ⚠️ NOT CONFIGURED (checked ${summary.checked.join(", ")})`;
  }
  const fallback = summary.source === "pi-auth-json" ? " ⚠️ pi store fallback" : "";
  return `OpenCode auth: ${summary.source ?? "unknown"} (${summary.fingerprint ?? "no fingerprint"})${fallback}`;
}
