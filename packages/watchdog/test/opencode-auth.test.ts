import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { getAuthAuditPath, type AuthAuditEvent } from "../../core/src/auth-audit.ts";
import {
  fingerprintOpenCodeKey,
  getPiAuthPath,
  readKeyFromStore,
} from "../../core/src/opencode-credentials.ts";
import {
  clearOpenCodeAuth,
  createOpenCodeAuthRuntime,
  getOpenCodeAuthStatus,
  getOpenCodeAuthPath,
  saveOpenCodeAuth,
  writeAuthFileAtomic,
} from "../src/opencode-auth.ts";

const KEY_ONE = "oc_dash_0123456789abcdefghij";
const KEY_TWO = "oc_dash_9876543210zyxwvutsrq";
const PI_KEY = "oc_pi_0123456789abcdefghijkl";
/** The entry name the `opencode` CLI writes — accepted by the resolver since #1. */
const LEGACY_KEY = "oc_legacy_0123456789abcdefgh";
const ENV_KEY = "oc_env_0123456789abcdefghij";

interface AuditLine extends AuthAuditEvent {
  [key: string]: unknown;
}

function auditLines(dataDir: string): AuditLine[] {
  const path = getAuthAuditPath(dataDir);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trimEnd()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AuditLine);
}

function auditText(dataDir: string): string {
  const path = getAuthAuditPath(dataDir);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

describe("dashboard credential changes are durable (#131, #132)", () => {
  let root: string;
  let dataDir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "phoenix-watchdog-auth-"));
    dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    env = {
      HOME: join(root, "home"),
      XDG_DATA_HOME: join(root, "xdg"),
    } as NodeJS.ProcessEnv;
    mkdirSync(join(root, "home"), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function savePiKey(key: string): void {
    const piPath = getPiAuthPath(env);
    mkdirSync(dirname(piPath), { recursive: true });
    writeFileSync(piPath, JSON.stringify({ "opencode-go": { type: "api", key } }));
  }

  it("a save makes the key effective and audits a fingerprint, never the key", () => {
    const status = saveOpenCodeAuth({
      dataDir,
      env,
      apiKey: KEY_ONE,
      provider: "opencode-go",
      modelId: "deepseek-v4.1-flash",
      restartRequested: true,
    });

    assert.equal(status.configured, true);
    assert.equal(status.source, "opencode-auth-json");
    assert.equal(status.fingerprint, fingerprintOpenCodeKey(KEY_ONE));
    assert.equal(status.storeConfigured, true);
    assert.deepEqual(status.warnings, []);
    // The store the key went into is the dashboard's, not the pi CLI's.
    assert.equal(status.authFilePath, getOpenCodeAuthPath(env));
    assert.equal(existsSync(getPiAuthPath(env)), false);

    const [event, ...rest] = auditLines(dataDir);
    assert.deepEqual(rest, [], "exactly one event per save");
    assert.equal(event?.action, "set");
    assert.equal(event?.actor, "dashboard");
    assert.equal(event?.source, "opencode-auth-json");
    assert.equal(event?.fingerprint, fingerprintOpenCodeKey(KEY_ONE));
    assert.equal(event?.previousFingerprint, null);
    assert.equal(event?.restartRequested, true);
    assert.deepEqual(event?.result, { configured: true, state: "configured" });
    assert.deepEqual(event?.model, { provider: "opencode-go", modelId: "deepseek-v4.1-flash" });

    // The whole point: a 51-char-class key must not reach the audit trail.
    const text = auditText(dataDir);
    assert.equal(text.includes(KEY_ONE), false);
    assert.equal(text.includes("oc_dash"), false);
  });

  it("records the fingerprint it replaced when the key changes", () => {
    saveOpenCodeAuth({ dataDir, env, apiKey: KEY_ONE });
    saveOpenCodeAuth({ dataDir, env, apiKey: KEY_TWO, restartRequested: false });

    const events = auditLines(dataDir);
    assert.equal(events.length, 2);
    assert.equal(events[1]?.previousFingerprint, fingerprintOpenCodeKey(KEY_ONE));
    assert.equal(events[1]?.fingerprint, fingerprintOpenCodeKey(KEY_TWO));
    assert.equal(events[1]?.restartRequested, false);
  });

  it("a clear audits the removed fingerprint and flips the status to unconfigured", () => {
    saveOpenCodeAuth({ dataDir, env, apiKey: KEY_ONE });
    const status = clearOpenCodeAuth(dataDir, env);

    assert.equal(status.configured, false);
    assert.equal(status.source, null);
    assert.equal(status.fingerprint, null);
    assert.equal(status.storeConfigured, false);

    const events = auditLines(dataDir);
    const clear = events.at(-1);
    assert.equal(clear?.action, "clear");
    assert.equal(clear?.previousFingerprint, fingerprintOpenCodeKey(KEY_ONE));
    assert.equal(clear?.fingerprint, null);
    assert.deepEqual(clear?.result, { configured: false, state: "unconfigured" });
    assert.equal(auditText(dataDir).includes(KEY_ONE), false);
  });

  it("records a clear that removed nothing", () => {
    const status = clearOpenCodeAuth(dataDir, env);
    assert.equal(status.configured, false);

    const events = auditLines(dataDir);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.action, "clear");
    assert.equal(events[0]?.previousFingerprint, null);
    assert.deepEqual(events[0]?.result, { configured: false, state: "unconfigured" });
  });

  it("reports the pi CLI store as the source when our store is empty", () => {
    savePiKey(PI_KEY);

    const status = getOpenCodeAuthStatus(dataDir, env);
    assert.equal(status.configured, true);
    assert.equal(status.source, "pi-auth-json");
    assert.equal(status.fingerprint, fingerprintOpenCodeKey(PI_KEY));
    // A key the dashboard cannot touch: `configured` is true, the dashboard store is empty.
    assert.equal(status.storeConfigured, false);
    assert.equal(status.piAuthFilePath, getPiAuthPath(env));
    assert.match(status.warnings.join(" "), /fallback/);
    assert.equal(status.warnings.join(" ").includes(PI_KEY), false);
  });

  it("surfaces the checked stores when nothing is configured", () => {
    const status = getOpenCodeAuthStatus(dataDir, env);
    assert.equal(status.configured, false);
    assert.equal(status.checked.length, 3);
    assert.match(status.warnings[0] ?? "", /No OpenCode credential is configured/);
  });

  it("records a model-only change without touching the credential", () => {
    saveOpenCodeAuth({ dataDir, env, provider: "anthropic", modelId: "claude-sonnet-4-5" });

    const events = auditLines(dataDir);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.action, "model");
    assert.deepEqual(events[0]?.model, { provider: "anthropic", modelId: "claude-sonnet-4-5" });
    assert.equal(existsSync(getOpenCodeAuthPath(env)), false);
  });

  it("removes both entry names a clear can be asked to remove, and nothing else", () => {
    const authPath = getOpenCodeAuthPath(env);
    mkdirSync(dirname(authPath), { recursive: true });
    writeFileSync(
      authPath,
      JSON.stringify({
        "opencode-go": { type: "api", key: KEY_ONE },
        opencode: { type: "api", key: LEGACY_KEY },
        "github-copilot": { type: "api", key: "gh_test_0123456789" },
      }),
    );

    const status = clearOpenCodeAuth(dataDir, env);

    assert.equal(status.configured, false);
    // Another provider's entry in the shared auth.json survives our clear.
    assert.deepEqual(JSON.parse(readFileSync(authPath, "utf8")), {
      "github-copilot": { type: "api", key: "gh_test_0123456789" },
    });
    assert.deepEqual(
      status.removedEntries?.map((entry) => entry.entryKey),
      ["opencode-go", "opencode"],
    );
  });

  it("never puts a masked key on the wire (#140 P2-1)", () => {
    const status = saveOpenCodeAuth({ dataDir, env, apiKey: KEY_ONE });
    assert.equal("maskedKey" in status, false);
    const wire = JSON.stringify(status);
    // Neither the first nor the last eight characters of the live key are shipped any more.
    assert.equal(wire.includes(KEY_ONE.slice(0, 8)), false);
    assert.equal(wire.includes(KEY_ONE.slice(-8)), false);
    assert.equal(wire.includes(KEY_ONE), false);
  });

  it("records the restart request and the slot on a clear", () => {
    saveOpenCodeAuth({ dataDir, env, apiKey: KEY_ONE });
    clearOpenCodeAuth(dataDir, env, {
      restartRequested: true,
      where: { slot: "green", generation: 7 },
    });

    const clear = auditLines(dataDir).at(-1);
    assert.equal(clear?.action, "clear");
    assert.equal(clear?.restartRequested, true);
    assert.equal(clear?.slot, "green");
    assert.equal(clear?.generation, 7);
  });

  it("reports that the provider is still configured when the env shadows a cleared store", () => {
    saveOpenCodeAuth({ dataDir, env, apiKey: KEY_ONE });
    env.OPENCODE_API_KEY = ENV_KEY;

    const status = clearOpenCodeAuth(dataDir, env);

    assert.equal(status.storeConfigured, false, "the dashboard store was emptied");
    assert.equal(status.configured, true, "the provider is still configured — via the env");
    assert.equal(status.source, "env");
    const clear = auditLines(dataDir).at(-1);
    assert.equal(clear?.fingerprint, null);
    assert.equal(clear?.previousFingerprint, fingerprintOpenCodeKey(KEY_ONE));
    assert.equal(clear?.effectiveSource, "env");
    assert.equal(clear?.effectiveFingerprint, fingerprintOpenCodeKey(ENV_KEY));
    assert.deepEqual(clear?.result, { configured: true, state: "configured" });
  });
});

/**
 * #140 P1-1 and P1-2: both findings were reproduced as passing probes — a clear that answered 200
 * and left the key live, and an audit fingerprint taken from the wrong store. Each test below fails
 * against the code that shipped in the reviewed head.
 */
describe("#140 security review round (P1)", () => {
  let root: string;
  let dataDir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "phoenix-watchdog-auth-review-"));
    dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    env = {
      HOME: join(root, "home"),
      XDG_DATA_HOME: join(root, "xdg"),
    } as NodeJS.ProcessEnv;
    mkdirSync(join(root, "home"), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("clears a store that only holds the legacy `opencode` entry (P1-1)", () => {
    const authPath = getOpenCodeAuthPath(env);
    mkdirSync(dirname(authPath), { recursive: true });
    writeFileSync(authPath, JSON.stringify({ opencode: { type: "api", key: LEGACY_KEY } }));
    assert.equal(
      getOpenCodeAuthStatus(dataDir, env).source,
      "opencode-auth-json",
      "precondition: the resolver honours the legacy entry",
    );

    const status = clearOpenCodeAuth(dataDir, env);

    // The bug: this stayed configured, the file still held the key, and the endpoint said ok.
    assert.equal(status.configured, false);
    assert.equal(status.source, null);
    assert.equal(status.storeConfigured, false);
    assert.equal(readKeyFromStore(authPath).key, null);
    assert.deepEqual(JSON.parse(readFileSync(authPath, "utf8")), {});
    assert.deepEqual(
      status.removedEntries?.map((entry) => entry.entryKey),
      ["opencode"],
    );

    const clear = auditLines(dataDir).at(-1);
    assert.equal(clear?.previousFingerprint, fingerprintOpenCodeKey(LEGACY_KEY));
    assert.deepEqual(clear?.entriesRemoved, ["opencode"]);
    assert.equal(auditText(dataDir).includes(LEGACY_KEY), false);
  });

  it("audits the key it wrote, not the env key that shadows it (P1-2)", () => {
    saveOpenCodeAuth({ dataDir, env, apiKey: KEY_ONE });
    env.OPENCODE_API_KEY = ENV_KEY;
    saveOpenCodeAuth({ dataDir, env, apiKey: KEY_TWO });

    const event = auditLines(dataDir).at(-1);
    assert.equal(event?.action, "set");
    // The bug: with the env var set this was fingerprint(ENV_KEY) — while the store held KEY_TWO.
    assert.equal(event?.fingerprint, fingerprintOpenCodeKey(KEY_TWO));
    assert.equal(event?.source, "opencode-auth-json");
    // previousFingerprint and fingerprint now describe the same store, so they are comparable.
    assert.equal(event?.previousFingerprint, fingerprintOpenCodeKey(KEY_ONE));
    // The key in force is recorded separately instead of overwriting the answer above.
    assert.equal(event?.effectiveSource, "env");
    assert.equal(event?.effectiveFingerprint, fingerprintOpenCodeKey(ENV_KEY));
    assert.deepEqual(event?.result, { configured: true, state: "configured" });

    assert.equal(readKeyFromStore(getOpenCodeAuthPath(env)).key, KEY_TWO);
    assert.equal(auditText(dataDir).includes(KEY_TWO), false);
  });
});

/**
 * #142: a verification probe emptied the **live** store to `{}`, which is indistinguishable from a
 * deliberate clear. Two guards, and the tests below prove both, including the property that matters
 * most: the writer itself refuses, so a future caller cannot sidestep the check.
 *
 * The scratch root is created under `/var/tmp` on purpose: it is outside `os.tmpdir()`, so these
 * tests exercise the same "real path" shape that caused the incident without touching the real
 * stores (`$HOME/.local/share/opencode/auth.json`, `$HOME/.pi/agent/auth.json`).
 */
describe("#142: a probe cannot empty the live credential store", () => {
  let root: string;
  let dataDir: string;
  let env: NodeJS.ProcessEnv;
  let realRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "phoenix-142-sandbox-"));
    dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    env = {
      HOME: join(root, "home"),
      XDG_DATA_HOME: join(root, "xdg"),
    } as NodeJS.ProcessEnv;
    mkdirSync(join(root, "home"), { recursive: true });
    realRoot = mkdtempSync(join("/var/tmp", "phoenix-142-real-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(realRoot, { recursive: true, force: true });
  });

  /** An `env` whose store lives outside `os.tmpdir()` — the incident's shape, in our own scratch. */
  function realEnv(): NodeJS.ProcessEnv {
    return {
      HOME: join(realRoot, "home"),
      XDG_DATA_HOME: join(realRoot, "xdg"),
    } as NodeJS.ProcessEnv;
  }

  function seedRealStore(key: string): { authPath: string; bytes: string; mtimeMs: number } {
    const authPath = getOpenCodeAuthPath(realEnv());
    mkdirSync(dirname(authPath), { recursive: true });
    const bytes = `${JSON.stringify({ "opencode-go": { type: "api", key } }, null, 2)}\n`;
    writeFileSync(authPath, bytes);
    return { authPath, bytes, mtimeMs: statSync(authPath).mtimeMs };
  }

  it("refuses a save from a test process and leaves the store byte-identical", () => {
    const seeded = seedRealStore(KEY_ONE);

    assert.throws(
      () => saveOpenCodeAuth({ dataDir, env: realEnv(), apiKey: KEY_TWO }),
      /Refusing to write the OpenCode credential store .*from a test process/,
    );

    assert.equal(readFileSync(seeded.authPath, "utf8"), seeded.bytes);
    assert.equal(statSync(seeded.authPath).mtimeMs, seeded.mtimeMs);
  });

  it("refuses a clear from a test process and leaves the key in place", () => {
    const seeded = seedRealStore(KEY_ONE);

    assert.throws(
      () => clearOpenCodeAuth(dataDir, realEnv()),
      /Refusing to write the OpenCode credential store .*from a test process/,
    );

    assert.equal(readKeyFromStore(seeded.authPath).key, KEY_ONE);
    assert.equal(readFileSync(seeded.authPath, "utf8"), seeded.bytes);
    assert.equal(statSync(seeded.authPath).mtimeMs, seeded.mtimeMs);
  });

  it("is not bypassed by calling writeAuthFileAtomic directly", () => {
    const authPath = getOpenCodeAuthPath(realEnv());

    assert.throws(
      () => writeAuthFileAtomic(authPath, {}),
      /Refusing to write the OpenCode credential store/,
    );

    // The bug this closes: the writer created the directory and the `{}` file before anyone looked.
    assert.equal(existsSync(authPath), false);
  });

  it("refuses an undeclared real-store write with no test marker, and allows the dashboard's", () => {
    const saved = process.env.NODE_TEST_CONTEXT;
    // Simulates a plain `node -e` probe: verified on Node 24 that `node:test` sets this variable in
    // test files but a bare `node -e` has none, so the marker alone could not have caught the
    // incident. `allowRealStore` is what closes that gap.
    delete process.env.NODE_TEST_CONTEXT;
    try {
      assert.throws(
        () => saveOpenCodeAuth({ dataDir, env: realEnv(), apiKey: KEY_ONE }),
        /no caller declared it/,
      );

      // The dashboard handler passes `allowRealStore: true`; the same call then works.
      saveOpenCodeAuth({ dataDir, env: realEnv(), apiKey: KEY_ONE, allowRealStore: true });
      assert.equal(readKeyFromStore(getOpenCodeAuthPath(realEnv())).key, KEY_ONE);
    } finally {
      if (saved === undefined) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = saved;
    }
  });

  it("warns and audits a non-clear write that leaves no provider keys", () => {
    const warnings: string[] = [];

    writeAuthFileAtomic(
      getOpenCodeAuthPath(env),
      {},
      {
        env,
        dataDir,
        reason: "set",
        warn: (message) => warnings.push(message),
      },
    );

    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /no provider credential entries/);
    assert.match(warnings[0] ?? "", /unexpected/);

    const emptied = auditLines(dataDir).filter((event) => event.action === "set");
    assert.equal(emptied.length, 1);
    assert.equal(emptied[0]?.fingerprint, null);
    assert.equal(emptied[0]?.source, null);
    // Not "dashboard": the dashboard did not do this, and saying it did is how #140 P1-2 misled.
    assert.equal(emptied[0]?.actor, "probe");
    assert.deepEqual(emptied[0]?.result, { configured: false, state: "unconfigured" });
  });

  it("does not double-report a deliberate clear as a probe write", () => {
    saveOpenCodeAuth({ dataDir, env, apiKey: KEY_ONE });
    const warnings: string[] = [];

    clearOpenCodeAuth(dataDir, env, { warn: (message) => warnings.push(message) });

    assert.match(warnings[0] ?? "", /deliberate clear/);
    const events = auditLines(dataDir);
    assert.equal(
      events.filter((event) => event.action === "set" && event.actor === "probe").length,
      0,
    );
    assert.equal(events.filter((event) => event.action === "clear").length, 1);
  });
});

describe("opencode auth CLI spawn error handling (#245)", () => {
  it("reports spawn error via onLine and clears active child state", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "phoenix-opencode-cli-err-"));
    try {
      // Executable file with a nonexistent interpreter passes accessSync(X_OK) so spawn emits ENOENT.
      const fakeBin = join(binDir, "opencode");
      writeFileSync(fakeBin, "#!/nonexistent-phoenix-interpreter\n", "utf8");
      chmodSync(fakeBin, 0o755);

      const runtime = createOpenCodeAuthRuntime({ env: { PATH: binDir } });
      assert.equal(runtime.isCliAvailable(), true);

      const lines: string[] = [];
      const first = runtime.startCli("list", (line) => lines.push(line));
      assert.equal(first.started, true);

      const deadline = Date.now() + 3_000;
      while (
        Date.now() < deadline &&
        !lines.some((l) => l.includes("Failed to start opencode CLI:"))
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }

      assert.ok(
        lines.some((line) => line.includes("[opencode-auth] Failed to start opencode CLI:")),
        `expected spawn error line, got: ${JSON.stringify(lines)}`,
      );

      // Active child state must be cleared so subsequent invocations do not return 409.
      const retryLines: string[] = [];
      const second = runtime.startCli("list", (line) => retryLines.push(line));
      assert.equal(second.started, true);

      const retryDeadline = Date.now() + 3_000;
      while (
        Date.now() < retryDeadline &&
        !retryLines.some((l) => l.includes("Failed to start opencode CLI:"))
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(
        retryLines.some((line) => line.includes("[opencode-auth] Failed to start opencode CLI:")),
      );
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});
