import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { getAuthAuditPath, type AuthAuditEvent } from "../../core/src/auth-audit.ts";
import { fingerprintOpenCodeKey, getPiAuthPath } from "../../core/src/opencode-credentials.ts";
import {
  clearOpenCodeAuth,
  getOpenCodeAuthStatus,
  getOpenCodeAuthPath,
  saveOpenCodeAuth,
} from "../src/opencode-auth.ts";

const KEY_ONE = "oc_dash_0123456789abcdefghij";
const KEY_TWO = "oc_dash_9876543210zyxwvutsrq";
const PI_KEY = "oc_pi_0123456789abcdefghijkl";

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
    assert.equal(status.maskedKey, "oc_d…ghij");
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
    assert.equal(status.maskedKey, null);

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
    assert.equal(status.maskedKey, "oc_p…ijkl");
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
});
