import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { redactAndClamp, redactSecrets } from "../src/redact.ts";

// Fixtures are assembled at runtime so push-protection scanners do not treat these
// test values as live credentials. They must still match the redaction patterns.
const fixture = (...parts: string[]): string => parts.join("");

const SECRETS: ReadonlyArray<[string, string]> = [
  ["github pat", fixture("ghp", "_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")],
  ["github fine-grained", fixture("github", "_pat_", "11ABCDEFG0abcdefghijklmnopqrstuvwxyz0123")],
  ["openai", fixture("sk", "-proj-", "abcdefghijklmnopqrstuvwxyz012345")],
  ["anthropic", fixture("sk", "-ant-api03-", "abcdefghijklmnopqrstuvwxyz")],
  ["opencode", fixture("oc", "_live_", "abcdefghijklmnopqrstuvwxyz01")],
  ["slack", fixture("xox", "b-", "000000000000", "-not-a-real-token")],
  ["aws", fixture("AKIA", "IOSFODNN7EXAMPL", "E")],
  ["google", fixture("AIza", "SyA1234567890abcdefghijklmnopqrstu", "v")],
  ["tailscale", fixture("tskey", "-auth-", "kAbCdEfGhIjKlMnOpQrStU")],
  ["telegram bot", fixture("595845", "7260", ":", "AAH4z9Vvvvvvvvvvvvvvvvvvvvvvvvvvvv", "v")],
  [
    "jwt",
    fixture("eyJhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiJmaXh0dXJlIn0", ".", "Zml4dHVyZS1zaWduYXR1cmU"),
  ],
  [
    "pem",
    fixture(
      "-----BEGIN RSA PRIVATE KEY-----",
      "\n",
      "FIXTURE-NOT-A-KEY-MATERIAL",
      "\n",
      "-----END RSA PRIVATE KEY-----",
    ),
  ],
  ["url creds", "postgres://phoenix:hunter2hunter2@db:5432/phoenix"],
  ["bearer", `Authorization: Bearer ${"abcdefghijklmnopqrstuvwxyz012345"}`],
  ["env assignment", "OPENCODE_API_KEY=sk-live-abcdefghijklmnop"],
  ["json assignment", `"password": "${fixture("fixture", "-pass", "word-value")}"`],
];

describe("redactSecrets", () => {
  it("redacts every known secret format", () => {
    for (const [label, secret] of SECRETS) {
      const { text, hits } = redactSecrets(`before ${secret} after`);
      assert.ok(hits > 0, `${label} was not redacted: ${text}`);
      assert.ok(text.startsWith("before "), `${label} ate the prefix: ${text}`);
      assert.ok(text.endsWith(" after"), `${label} ate the suffix: ${text}`);
      assert.ok(!text.includes(secret), `${label} survived: ${text}`);
    }
  });

  it("keeps a debuggable head/tail hint", () => {
    const { text } = redactSecrets(
      `token=${fixture("ghp", "_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")}`,
    );
    assert.match(text, /\[redacted:ghp_…6789\]/);
  });

  it("leaves ordinary output untouched", () => {
    const safe = [
      "commit d28f9c6 is on main",
      "sha256 6f3a1c0b9e8d7f2a1b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192",
      "uuid 8b6e1a4f-0dc2-4a6b-9f1d-2f7c3b5e9a01",
      "pnpm test: 40 passing",
      "file packages/core/src/redact.ts",
      "port 3030, host 127.0.0.1",
    ];
    for (const line of safe) {
      const { text, hits } = redactSecrets(line);
      assert.equal(hits, 0, `false positive on "${line}" -> ${text}`);
      assert.equal(text, line);
    }
  });

  it("is idempotent", () => {
    const once = redactSecrets("OPENCODE_API_KEY=abcdefghijklmnop").text;
    const twice = redactSecrets(once);
    assert.equal(twice.text, once);
    assert.equal(twice.hits, 0);
  });

  it("redacts before clamping so split secrets cannot leak", () => {
    const secret = fixture("sk", "-proj-", "abcdefghijklmnopqrstuvwxyz012345");
    const clamped = redactAndClamp(`padding padding ${secret}`, 30);
    assert.ok(clamped.length <= 30);
    assert.ok(!clamped.includes(secret.slice(0, 10)), `partial secret leaked: ${clamped}`);
  });
});
