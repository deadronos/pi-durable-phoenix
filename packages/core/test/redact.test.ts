import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { redactAndClamp, redactConfigSnapshot, redactSecrets } from "../src/redact.ts";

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

describe("redactSecrets edge cases (#109)", () => {
  it("masks the password when user and password are the same string", () => {
    const url = "https://secret123:secret123@example.test/path";
    const { text } = redactSecrets(url);
    assert.equal(text, "https://secret123:[redacted]@example.test/path");
    assert.equal(text.split("secret123").length - 1, 1, "username occurrence must survive");
  });

  it("matches sk-ant- keys with the anthropic pattern instead of the openai one", () => {
    const key = fixture("sk", "-ant-api03-", "abcdefghijklmnopqrstuvwxyz");
    const { text, hits } = redactSecrets(`key ${key} end`);
    assert.equal(hits, 1);
    assert.equal(text, "key [redacted:sk-a…wxyz] end");
  });

  it("hides short secrets completely instead of revealing most of them", () => {
    // 9–15 characters: a 4+4 hint would expose almost the whole secret.
    const { text } = redactSecrets(`postgres://phoenix:hunter2pw@db:5432/phoenix`);
    assert.ok(text.includes(":[redacted]@"), `unexpected mask: ${text}`);
    assert.ok(!text.includes("hunter2pw"));
  });

  it("survives a wall of unclosed PEM headers without swallowing a real key", () => {
    const unclosed = Array.from({ length: 2_000 }, () => "-----BEGIN RSA PRIVATE KEY-----").join(
      "\n",
    );
    const key = fixture(
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "\n",
      "FIXTURE-NOT-A-KEY-MATERIAL",
      "\n",
      "-----END OPENSSH PRIVATE KEY-----",
    );
    const started = performance.now();
    const { text, hits } = redactSecrets(`${unclosed}\n${key}\n`);
    const elapsed = performance.now() - started;
    assert.ok(hits >= 1, "the closed key must still be redacted");
    assert.ok(!text.includes("FIXTURE-NOT-A-KEY-MATERIAL"));
    // Coarse guard: the old lazy `[\\s\\S]*?` pattern was quadratic in the header count.
    assert.ok(elapsed < 1_000, `redaction took ${elapsed.toFixed(0)}ms`);
  });
});

describe("redactConfigSnapshot", () => {
  const config = {
    model: { provider: "opencode", modelId: "deepseek-v4" },
    desktop: {
      enabled: true,
      vnc: { enabled: true, port: 5900, bind: "127.0.0.1", password: "vnc1234" },
    },
    mcp: {
      servers: {
        notion: { enabled: true, command: "npx", env: { NOTION_TOKEN: "ntn_short" } },
      },
    },
    roles: { users: { "123": { role: "owner" } } },
  };

  it("redacts short secrets that the text patterns cannot see", () => {
    const text = JSON.stringify(redactConfigSnapshot(config));
    assert.ok(!text.includes("vnc1234"), text);
    assert.ok(!text.includes("ntn_short"), text);
    assert.ok(text.includes('"password":"[redacted]"'), text);
  });

  it("keeps non-sensitive structure intact and does not mutate the input", () => {
    const snapshot = redactConfigSnapshot(config) as typeof config;
    assert.equal(snapshot.model.modelId, "deepseek-v4");
    assert.equal(snapshot.desktop.vnc.port, 5900);
    assert.equal(snapshot.desktop.vnc.bind, "127.0.0.1");
    assert.equal(snapshot.roles.users["123"]!.role, "owner");
    assert.equal(config.desktop.vnc.password, "vnc1234", "input must not be mutated");
  });
});

describe("config scrubbing is precise (#109 review)", () => {
  it("keeps numeric tuning knobs that merely look credential-ish", () => {
    const config = {
      harness: {
        compaction: {
          reserveTokens: 600_000,
          keepRecentTokens: 20_000,
          backgroundTokens: 32_768,
          maxContextTokens: 400_000,
        },
        maxTurns: 40,
      },
      desktop: { screenshotMaxBytes: 8_388_608, inputSettleMs: 150, vnc: { port: 5900 } },
      tools: { bashTimeoutMs: 120_000 },
      telegram: { liveProgress: true, progressThrottleMs: 2_000 },
    };
    const text = JSON.stringify(redactConfigSnapshot(config));
    for (const expected of [
      '"reserveTokens":600000',
      '"keepRecentTokens":20000',
      '"backgroundTokens":32768',
      '"maxContextTokens":400000',
      '"screenshotMaxBytes":8388608',
      '"bashTimeoutMs":120000',
      '"liveProgress":true',
    ]) {
      assert.ok(text.includes(expected), `${expected} must survive: ${text}`);
    }
    assert.ok(!text.includes("[redacted]"));
  });

  it("still scrubs string credentials under camelCase, snake and upper-case names", () => {
    const config = {
      desktop: { vnc: { password: "abc1234" } },
      mcp: {
        servers: {
          notion: { env: { NOTION_TOKEN: "ntn_x", DEBUG: true, TIMEOUT: 30 } },
        },
      },
      providers: {
        opencode: { apiKey: "sk-live-abcdefghijklmnop", client_secret: "s", refreshToken: "r" },
      },
    };
    const snapshot = redactConfigSnapshot(config) as typeof config;
    assert.equal(snapshot.desktop.vnc.password, "[redacted]");
    assert.equal(snapshot.mcp.servers.notion.env.NOTION_TOKEN, "[redacted]");
    assert.equal(snapshot.providers.opencode.apiKey, "[redacted]");
    assert.equal(snapshot.providers.opencode.client_secret, "[redacted]");
    assert.equal(snapshot.providers.opencode.refreshToken, "[redacted]");
    // Non-string env entries are configuration, not credentials.
    assert.deepEqual(snapshot.mcp.servers.notion.env.DEBUG, true);
    assert.deepEqual(snapshot.mcp.servers.notion.env.TIMEOUT, 30);
  });
});

describe("PEM bodies over the length bound (#109 review)", () => {
  it("masks an oversized block instead of leaving the key in the clear", () => {
    const body = "A".repeat(120_000);
    const key = fixture(
      "-----BEGIN RSA PRIVATE KEY-----",
      "\n",
      body,
      "\n",
      "-----END RSA PRIVATE KEY-----",
    );
    const { text, hits } = redactSecrets(`before ${key} after`);
    assert.ok(hits >= 1, "an oversized PEM body must not fall through unredacted");
    assert.ok(!text.includes(body.slice(0, 200)), "key material survived");
    assert.ok(text.startsWith("before "), "the prefix must survive");
  });
});
