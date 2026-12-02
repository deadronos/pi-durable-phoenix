import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  describeCheckedStores,
  describeOpenCodeAuth,
  describeStoreLocation,
  fingerprintOpenCodeKey,
  getOpenCodeAuthPath,
  getPiAuthPath,
  hydrateOpenCodeKey,
  openCodeAuthWarningDetails,
  openCodeAuthWarnings,
  resolveOpenCodeKey,
  summarizeOpenCodeKey,
} from "../src/opencode-credentials.ts";

const ENV_KEY = "oc_env_0123456789abcdefghij";
const STORE_KEY = "oc_store_0123456789abcdefghij";
const PI_KEY = "oc_pi_0123456789abcdefghijkl";

function storeJson(key: string): string {
  return `${JSON.stringify({ "opencode-go": { type: "api", key } }, null, 2)}\n`;
}

function writeStore(path: string, key: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, storeJson(key));
}

describe("OpenCode credential resolution (#131)", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "phoenix-oc-resolver-"));
    env = {
      HOME: join(root, "home"),
      XDG_DATA_HOME: join(root, "xdg"),
    } as NodeJS.ProcessEnv;
    mkdirSync(join(root, "home"), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("prefers the environment variable over both file stores", () => {
    writeStore(getOpenCodeAuthPath(env), STORE_KEY);
    writeStore(getPiAuthPath(env), PI_KEY);
    env.OPENCODE_API_KEY = ENV_KEY;

    const resolution = resolveOpenCodeKey(env);
    assert.equal(resolution.source, "env");
    assert.equal(resolution.key, ENV_KEY);
    assert.equal(resolution.fingerprint, fingerprintOpenCodeKey(ENV_KEY));
  });

  it("treats an empty OPENCODE_API_KEY as absent and hydrates from the dashboard store", () => {
    writeStore(getOpenCodeAuthPath(env), STORE_KEY);
    env.OPENCODE_API_KEY = "   ";

    const resolution = resolveOpenCodeKey(env);
    assert.equal(resolution.source, "opencode-auth-json");
    assert.equal(resolution.key, STORE_KEY);
    // The env store is still reported, with the reason it yielded nothing.
    assert.equal(resolution.checkedStores[0]?.store, "env");
    assert.equal(resolution.checkedStores[0]?.note, "empty");
    assert.equal(resolution.checkedStores[0]?.found, false);
  });

  it("prefers the dashboard store over the pi CLI store and reports the disagreement", () => {
    writeStore(getOpenCodeAuthPath(env), STORE_KEY);
    writeStore(getPiAuthPath(env), PI_KEY);

    const resolution = resolveOpenCodeKey(env);
    assert.equal(resolution.source, "opencode-auth-json");
    assert.equal(resolution.key, STORE_KEY);
    assert.deepEqual(resolution.disagreement, {
      ours: fingerprintOpenCodeKey(STORE_KEY),
      pi: fingerprintOpenCodeKey(PI_KEY),
    });

    // Both fingerprints, and no key material anywhere in the human-facing text.
    const warnings = openCodeAuthWarnings(resolution, env);
    const text = warnings.join("\n");
    assert.match(text, /Two credential stores hold different keys/);
    assert.match(text, /sha256:/);
    assert.equal(text.includes(STORE_KEY), false);
    assert.equal(text.includes(PI_KEY), false);
  });

  it("falls back to the pi CLI store when ours has no key", () => {
    writeStore(getPiAuthPath(env), PI_KEY);

    const resolution = resolveOpenCodeKey(env);
    assert.equal(resolution.source, "pi-auth-json");
    assert.equal(resolution.key, PI_KEY);
    assert.equal(resolution.disagreement, null);
    assert.match(openCodeAuthWarnings(resolution, env).join(" "), /fallback/);
  });

  it("reads the pi store without ever writing to it", () => {
    const piPath = getPiAuthPath(env);
    const original = storeJson(PI_KEY);
    mkdirSync(dirname(piPath), { recursive: true });
    writeFileSync(piPath, original);

    const resolution = hydrateOpenCodeKey(env);
    assert.equal(resolution.source, "pi-auth-json");
    assert.equal(env.OPENCODE_API_KEY, PI_KEY);
    // Byte-identical: no rewrite, no reformat, no 0600 "fix-up" of the file pi owns.
    assert.equal(readFileSync(piPath, "utf8"), original);
  });

  it("hydrates nothing when no store holds a key, and still resolves cleanly", () => {
    const resolution = hydrateOpenCodeKey(env);
    assert.equal(resolution.key, null);
    assert.equal(resolution.source, null);
    assert.equal(env.OPENCODE_API_KEY, undefined);

    const summary = summarizeOpenCodeKey(resolution, env);
    assert.equal(summary.configured, false);
    assert.equal(summary.checked.length, 3);
    assert.match(summary.warnings[0] ?? "", /No OpenCode credential is configured/);
    // Every store is named, with what it held — the boot log and `/status` use this.
    const checked = describeCheckedStores(resolution, env);
    assert.deepEqual(checked, [
      "OPENCODE_API_KEY (missing)",
      join(root, "xdg", "opencode", "auth.json") + " (missing)",
      "~/.pi/agent/auth.json (missing)",
    ]);
    assert.match(describeOpenCodeAuth(summary), /NOT CONFIGURED/);
  });

  it("ignores a malformed store instead of failing the boot", () => {
    const ownPath = getOpenCodeAuthPath(env);
    mkdirSync(dirname(ownPath), { recursive: true });
    writeFileSync(ownPath, "{ not json");
    writeStore(getPiAuthPath(env), PI_KEY);

    const resolution = resolveOpenCodeKey(env);
    assert.equal(resolution.source, "pi-auth-json");
    assert.equal(
      resolution.checkedStores.find((store) => store.store === "opencode-auth-json")?.note,
      "malformed",
    );
  });

  it("honours the PHOENIX_OPENCODE_AUTH_PATH and PHOENIX_PI_AUTH_PATH overrides", () => {
    const ownPath = join(root, "custom", "own.json");
    const piPath = join(root, "custom", "pi.json");
    writeStore(ownPath, STORE_KEY);
    writeStore(piPath, PI_KEY);
    env.PHOENIX_OPENCODE_AUTH_PATH = ownPath;
    env.PHOENIX_PI_AUTH_PATH = piPath;

    assert.equal(getOpenCodeAuthPath(env), ownPath);
    assert.equal(getPiAuthPath(env), piPath);
    assert.equal(resolveOpenCodeKey(env).key, STORE_KEY);
  });

  it("never puts the key in a fingerprint or a status line", () => {
    const fingerprint = fingerprintOpenCodeKey(STORE_KEY);
    assert.match(fingerprint, /^sha256:[0-9a-f]{8} len:\d+$/);
    assert.equal(fingerprint.includes(STORE_KEY), false);
    assert.notEqual(fingerprintOpenCodeKey(PI_KEY), fingerprint);
    assert.equal(fingerprintOpenCodeKey(STORE_KEY), fingerprint);
  });

  it("warns that a set env var shadows a stored key", () => {
    writeStore(getOpenCodeAuthPath(env), STORE_KEY);
    env.OPENCODE_API_KEY = ENV_KEY;

    const warnings = openCodeAuthWarnings(resolveOpenCodeKey(env), env);
    assert.match(warnings.join(" "), /takes precedence over the stored key/);
  });

  // #140 P2-3: the disagreement warning named "dashboard store" and "pi store" but never the two
  // paths, which is the only actionable part of it.
  it("names both paths in the disagreement warning (#140 P2-3)", () => {
    writeStore(getOpenCodeAuthPath(env), STORE_KEY);
    writeStore(getPiAuthPath(env), PI_KEY);

    const resolution = resolveOpenCodeKey(env);
    const [warning] = openCodeAuthWarningDetails(resolution, env).filter(
      (candidate) => candidate.code === "disagreement",
    );
    assert.ok(warning !== undefined, "a disagreement produces exactly one warning");
    assert.equal(
      warning.message.includes(describeStoreLocation(resolution, "opencode-auth-json", env)),
      true,
    );
    assert.equal(warning.message.includes("~/.pi/agent/auth.json"), true);
    assert.match(warning.message, /sha256:/);
    assert.equal(warning.message.includes(STORE_KEY), false);
  });

  it("codes every warning so a status line can avoid repeating one (#140 P2-3)", () => {
    writeStore(getOpenCodeAuthPath(env), STORE_KEY);
    writeStore(getPiAuthPath(env), PI_KEY);
    env.OPENCODE_API_KEY = ENV_KEY;

    const summary = summarizeOpenCodeKey(resolveOpenCodeKey(env), env);
    assert.deepEqual(
      summary.warningDetails.map((warning) => warning.code),
      ["disagreement", "env-precedence"],
    );
    assert.deepEqual(
      summary.warnings,
      summary.warningDetails.map((warning) => warning.message),
      "the string list stays the same content as the coded one",
    );
  });
});
