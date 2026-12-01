import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatOriginMarker,
  normalizeProvenance,
  provenanceSource,
  stripOriginMarker,
  withOriginMarker,
} from "../src/origin.ts";

describe("message origin markers (#76)", () => {
  it("formats each origin family", () => {
    assert.equal(
      formatOriginMarker({ source: "telegram", role: "owner" }),
      "[from user:owner via telegram]",
    );
    assert.equal(
      formatOriginMarker({ source: "browser", role: "guest" }),
      "[from user:guest via browser]",
    );
    assert.equal(formatOriginMarker({ source: "telegram" }), "[from user via telegram]");
    assert.equal(
      formatOriginMarker({ source: "subagent", sessionKey: "agent:main:subagent-xy" }),
      "[from agent:main:subagent-xy]",
    );
    assert.equal(formatOriginMarker({ source: "cron", jobId: "morning" }), "[from cron:morning]");
    assert.equal(formatOriginMarker({ source: "system", reason: "boot" }), "[from system:boot]");
  });

  it("prefixes text idempotently and replaces a stale marker", () => {
    const origin = { source: "subagent" as const, sessionKey: "agent:main:subagent-a" };
    const once = withOriginMarker("report text", origin);
    assert.equal(once, "[from agent:main:subagent-a] report text");
    assert.equal(withOriginMarker(once, origin), once);
    // A different origin rewrites the marker instead of stacking a second one.
    assert.equal(
      withOriginMarker(once, { source: "cron", jobId: "nightly" }),
      "[from cron:nightly] report text",
    );
  });

  it("reads legacy bare-string provenance and the new object form", () => {
    assert.deepEqual(normalizeProvenance("telegram"), { source: "telegram" });
    assert.deepEqual(normalizeProvenance({ source: "cron", jobId: "j1" }), {
      source: "cron",
      jobId: "j1",
    });
    assert.equal(normalizeProvenance("nonsense"), undefined);
    assert.equal(normalizeProvenance({ source: "nope" }), undefined);
    assert.equal(normalizeProvenance(null), undefined);
  });

  it("keeps the Control UI transcript contract: system renders as unknown", () => {
    assert.equal(provenanceSource("telegram"), "telegram");
    assert.equal(provenanceSource({ source: "subagent", sessionKey: "k" }), "subagent");
    assert.equal(provenanceSource({ source: "system", reason: "boot" }), "unknown");
    assert.equal(provenanceSource(undefined), "unknown");
  });
});

describe("origin marker projection", () => {
  it("strips a marker for display surfaces that render their own badge", () => {
    assert.equal(stripOriginMarker("[from user:owner via telegram] Hello"), "Hello");
    assert.equal(stripOriginMarker("no marker here"), "no marker here");
    // Only a leading marker is a marker: prose that mentions one keeps its text.
    assert.equal(stripOriginMarker("note: [from cron:x] later"), "note: [from cron:x] later");
  });
});
