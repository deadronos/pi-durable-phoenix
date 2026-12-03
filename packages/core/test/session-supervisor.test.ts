import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_SESSION_SUPERVISOR,
  resolveSessionSupervisorConfig,
  sessionIsWedged,
  type SessionSupervisorConfig,
} from "../src/session-supervisor.ts";

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const config: SessionSupervisorConfig = DEFAULT_SESSION_SUPERVISOR;

describe("Session supervisor config (#126)", () => {
  it("fills defaults for a partial block instead of disabling the supervisor", () => {
    // The #57 lesson: `sessions` has no section defaults, so absent keys must degrade to the
    // documented defaults, never to "off".
    assert.deepEqual(resolveSessionSupervisorConfig(undefined), DEFAULT_SESSION_SUPERVISOR);
    assert.deepEqual(resolveSessionSupervisorConfig({}), DEFAULT_SESSION_SUPERVISOR);
    const partial = resolveSessionSupervisorConfig({ idleNudgeMs: 120_000 });
    assert.equal(partial.enabled, true);
    assert.equal(partial.idleNudgeMs, 120_000);
    assert.equal(partial.intervalMs, DEFAULT_SESSION_SUPERVISOR.intervalMs);
    assert.equal(partial.idleReclaimMs, DEFAULT_SESSION_SUPERVISOR.idleReclaimMs);
  });

  it("never accepts a reclaim threshold below the nudge threshold", () => {
    const resolved = resolveSessionSupervisorConfig({
      idleNudgeMs: 600_000,
      idleReclaimMs: 60_000,
    });
    assert.equal(resolved.idleReclaimMs, 600_000);
    assert.equal(resolved.minNudges, DEFAULT_SESSION_SUPERVISOR.minNudges);
  });
});

describe("Shared wedge predicate (#126)", () => {
  it("reports the same wedge rule to every surface, and never for main or a chat", () => {
    const idle = { updatedAt: T0, lastActivityAt: T0, inFlightTools: 0, state: "running" };
    assert.equal(sessionIsWedged({ ...idle, kind: "task" }, T0 + 20 * MINUTE, config), true);
    assert.equal(sessionIsWedged({ ...idle, kind: "main" }, T0 + 20 * MINUTE, config), false);
    assert.equal(sessionIsWedged({ ...idle, kind: "chat" }, T0 + 20 * MINUTE, config), false);
    assert.equal(
      sessionIsWedged({ ...idle, kind: "task", liveRun: true }, T0 + 20 * MINUTE, config),
      false,
      "a run in progress is not a wedge",
    );
    assert.equal(
      sessionIsWedged({ ...idle, kind: "task", inFlightTools: 1 }, T0 + 20 * MINUTE, config),
      false,
    );
    assert.equal(
      sessionIsWedged({ ...idle, kind: "task", state: "done" }, T0 + 20 * MINUTE, config),
      false,
    );
  });
});
