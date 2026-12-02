import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  appendAuthAuditEvent,
  AUTH_AUDIT_FILE,
  AUTH_AUDIT_MAX_BYTES,
  getAuthAuditPath,
  type AuthAuditEvent,
} from "../src/auth-audit.ts";
import { fingerprintOpenCodeKey } from "../src/opencode-credentials.ts";

const KEY = "oc_audit_0123456789abcdefghij";

function event(overrides: Partial<AuthAuditEvent> = {}): AuthAuditEvent {
  return {
    timestamp: "2026-12-02T10:00:00.000Z",
    type: "auth",
    action: "clear",
    actor: "dashboard",
    provider: "opencode-go",
    source: null,
    fingerprint: null,
    previousFingerprint: fingerprintOpenCodeKey(KEY),
    result: { configured: false, state: "unconfigured" },
    ...overrides,
  };
}

function lines(path: string): string[] {
  return readFileSync(path, "utf8").trimEnd().split("\n").filter(Boolean);
}

describe("auth audit trail (#132)", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "phoenix-auth-audit-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("appends one JSON line per event, mode 0600, and never the key", () => {
    const path = appendAuthAuditEvent(dataDir, event());
    assert.equal(path, getAuthAuditPath(dataDir));
    assert.equal(path, join(dataDir, AUTH_AUDIT_FILE));

    const [line] = lines(path as string);
    const parsed = JSON.parse(line as string) as AuthAuditEvent;
    assert.equal(parsed.action, "clear");
    assert.equal(parsed.result.state, "unconfigured");
    assert.equal(parsed.previousFingerprint, fingerprintOpenCodeKey(KEY));
    // The fingerprint is the only trace of the value, and the value is nowhere in the file.
    assert.equal(readFileSync(path as string, "utf8").includes(KEY), false);
    assert.equal(readFileSync(path as string, "utf8").includes("oc_audit"), false);

    if (process.platform !== "win32") {
      assert.equal(statSync(path as string).mode & 0o777, 0o600);
    }

    appendAuthAuditEvent(dataDir, event({ action: "set" }));
    assert.equal(lines(path as string).length, 2, "append-only: earlier events are kept");
  });

  it("rotates at the cap instead of growing forever", () => {
    const path = getAuthAuditPath(dataDir);
    mkdirSync(dataDir, { recursive: true });
    const filler = `${JSON.stringify(event({ action: "resolve" }))}\n`;
    const fillerCount = Math.ceil((AUTH_AUDIT_MAX_BYTES + 1024) / filler.length);
    writeFileSync(path, filler.repeat(fillerCount));
    const before = statSync(path).size;
    assert.ok(before >= AUTH_AUDIT_MAX_BYTES);

    assert.equal(appendAuthAuditEvent(dataDir, event()), path);

    // One generation of rotation keeps the pair bounded at ~2x the cap, and the old events are
    // still on disk rather than truncated away.
    const live = statSync(path).size;
    const rotated = statSync(`${path}.1`).size;
    assert.equal(live, `${JSON.stringify(event())}\n`.length);
    assert.equal(rotated, before);
    assert.ok(live < AUTH_AUDIT_MAX_BYTES);
    assert.equal(lines(`${path}.1`).length, fillerCount);

    // A second rotation replaces the older generation rather than accumulating files.
    writeFileSync(path, filler.repeat(fillerCount));
    appendAuthAuditEvent(dataDir, event());
    assert.ok(statSync(`${path}.1`).size >= AUTH_AUDIT_MAX_BYTES);
  });

  // #140 P2-2: the rename carried the live file's mode to `.1`, so a file created before this
  // module set 0600 kept 0644 for a whole generation.
  it("gives the rotated generation 0600 too (#140 P2-2)", () => {
    if (process.platform === "win32") return;
    const path = getAuthAuditPath(dataDir);
    const filler = `${JSON.stringify(event({ action: "resolve" }))}\n`;
    const fillerCount = Math.ceil((AUTH_AUDIT_MAX_BYTES + 1024) / filler.length);
    writeFileSync(path, filler.repeat(fillerCount), { mode: 0o644 });
    chmodSync(path, 0o644);
    assert.equal(statSync(path).mode & 0o777, 0o644, "precondition: a loose inherited mode");

    appendAuthAuditEvent(dataDir, event());

    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(`${path}.1`).mode & 0o777, 0o600);
  });

  it("never throws when the audit path cannot be written", () => {
    // A file where the directory should be: mkdir fails, so the append cannot happen.
    const blocked = join(dataDir, "blocked");
    writeFileSync(blocked, "not a directory");
    assert.equal(appendAuthAuditEvent(blocked, event()), null);
  });
});
