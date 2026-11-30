import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyToolExposure,
  describeToolExposure,
  matchesToolPattern,
  RECOMMENDED_ALWAYS_OFFERED,
} from "../src/tool-policy.ts";

describe("tool exposure policy (#64)", () => {
  it("matches exact names and prefix wildcards only", () => {
    assert.equal(matchesToolPattern("bash", "bash"), true);
    assert.equal(matchesToolPattern("bash", "ba"), false);
    assert.equal(matchesToolPattern("subagent_spawn", "subagent_*"), true);
    assert.equal(matchesToolPattern("subagent_spawn", "subagent*"), true);
    assert.equal(matchesToolPattern("phoenix_status", "subagent_*"), false);
    assert.equal(matchesToolPattern("anything", "  "), false);
  });

  it("splits a surface into offered, deferred and removed", () => {
    const exposure = classifyToolExposure(
      ["read", "bash", "subagent_spawn", "subagent_close", "cron_add", "codemode"],
      { defer: ["subagent_*", "codemode"], without: ["cron_*"] },
    );
    assert.deepEqual(exposure.offered, ["read", "bash"]);
    assert.deepEqual(exposure.deferred, ["subagent_spawn", "subagent_close", "codemode"]);
    assert.deepEqual(exposure.removed, ["cron_add"]);
    assert.equal(describeToolExposure(exposure), "2 offered, 3 deferred, 1 removed");
  });

  it("lets `without` win over `defer`", () => {
    const exposure = classifyToolExposure(["phoenix_request_rebuild"], {
      defer: ["phoenix_*"],
      without: ["phoenix_request_rebuild"],
    });
    assert.deepEqual(exposure.removed, ["phoenix_request_rebuild"]);
    assert.deepEqual(exposure.deferred, []);
  });

  it("is a no-op for an empty policy, which keeps today's behaviour", () => {
    const names = ["read", "bash", "phoenix_status"];
    const exposure = classifyToolExposure(names);
    assert.deepEqual(exposure.offered, names);
    assert.deepEqual(exposure.deferred, []);
    assert.deepEqual(exposure.removed, []);
    assert.equal(describeToolExposure(exposure), "3 offered");
  });

  it("keeps the recommended hot path out of any sensible defer set", () => {
    const exposure = classifyToolExposure(RECOMMENDED_ALWAYS_OFFERED, {
      defer: [
        "subagent_*",
        "skill_*",
        "cron_*",
        "phoenix_request_*",
        "phoenix_sync_*",
        "phoenix_preflight",
        "phoenix_queue_wakeup",
        "codemode",
      ],
    });
    assert.deepEqual(exposure.deferred, []);
    assert.equal(exposure.offered.length, RECOMMENDED_ALWAYS_OFFERED.length);
  });
});
