import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decideSupervisorAction,
  DEFAULT_SESSION_SUPERVISOR,
  describeWedge,
  formatIdleDuration,
  nudgeText,
  resolveSessionSupervisorConfig,
  sessionIsWedged,
  taskMayResume,
  type SessionSupervisorConfig,
} from "../src/session-supervisor.ts";

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;

type Candidate = Parameters<typeof decideSupervisorAction>[0];

function candidate(over: Partial<Candidate> = {}): Candidate {
  return {
    kind: "task",
    state: "running",
    updatedAt: T0,
    lastActivityAt: T0,
    inFlightTools: 0,
    nudges: 0,
    lastNudgedAt: null,
    ...over,
  };
}

const config: SessionSupervisorConfig = DEFAULT_SESSION_SUPERVISOR;

describe("Session supervisor policy (#126)", () => {
  it("leaves a session that is still working alone", () => {
    assert.deepEqual(decideSupervisorAction(candidate(), T0 + 4 * MINUTE, config), {
      kind: "none",
      reason: "active",
    });
  });

  it("nudges at T1 (5 minutes) and only once per window", () => {
    const nudged = decideSupervisorAction(candidate(), T0 + 5 * MINUTE, config);
    assert.equal(nudged.kind, "nudge");
    assert.equal(nudged.kind === "nudge" ? nudged.idleMinutes : -1, 5);

    // A second nudge inside the same window would just be noise.
    const recent = decideSupervisorAction(
      candidate({ nudges: 1, lastNudgedAt: T0 + 5 * MINUTE }),
      T0 + 7 * MINUTE,
      config,
    );
    assert.deepEqual(recent, { kind: "none", reason: "nudged-recently" });

    const second = decideSupervisorAction(
      candidate({ nudges: 1, lastNudgedAt: T0 + 5 * MINUTE }),
      T0 + 10 * MINUTE,
      config,
    );
    assert.equal(second.kind, "nudge");
  });

  it("never nudges a session inside a tool call, however long that call runs", () => {
    // The 2h tool: idle by wall clock, working by evidence.
    const twoHourTool = candidate({ lastActivityAt: T0, inFlightTools: 1 });
    assert.deepEqual(decideSupervisorAction(twoHourTool, T0 + 120 * MINUTE, config), {
      kind: "none",
      reason: "in-flight-tool",
    });
    // …and it is not reclaimed either.
    assert.deepEqual(
      decideSupervisorAction(candidate({ inFlightTools: 3, nudges: 5 }), T0 + 240 * MINUTE, config),
      { kind: "none", reason: "in-flight-tool" },
    );
  });

  it("reclaims at T2 (15 minutes) once its nudges are exhausted, and says why", () => {
    const action = decideSupervisorAction(
      candidate({ nudges: 2, lastNudgedAt: T0 + 10 * MINUTE }),
      T0 + 15 * MINUTE,
      config,
    );
    assert.equal(action.kind, "reclaim");
    if (action.kind !== "reclaim") return;
    assert.equal(action.reason, "wedged: idle 15m, no in-flight tool, no state change");
    assert.equal(action.idleMinutes, 15);
  });

  it("stops nudging once its nudges are spent, and waits for T2", () => {
    // Already nudged twice, still under T2: say nothing more, the reclaim is the next step.
    assert.deepEqual(
      decideSupervisorAction(
        candidate({ nudges: 2, lastNudgedAt: T0 + 5 * MINUTE }),
        T0 + 6 * MINUTE,
        config,
      ),
      { kind: "none", reason: "nudges-exhausted" },
    );
    // Past T2 with a nudge still owed: ask once more before judging (#126: never a silent kill).
    assert.equal(
      decideSupervisorAction(
        candidate({ nudges: 1, lastNudgedAt: T0 + 5 * MINUTE }),
        T0 + 16 * MINUTE,
        config,
      ).kind,
      "nudge",
    );
  });

  it("ignores sessions that are not background work", () => {
    assert.deepEqual(
      decideSupervisorAction(candidate({ state: "done" }), T0 + 60 * MINUTE, config),
      {
        kind: "none",
        reason: "not-running",
      },
    );
    assert.deepEqual(
      decideSupervisorAction(candidate({ state: "waiting" }), T0 + 60 * MINUTE, config),
      { kind: "none", reason: "not-running" },
    );
    assert.deepEqual(
      decideSupervisorAction(candidate({ kind: "chat" }), T0 + 60 * MINUTE, config),
      { kind: "none", reason: "interactive" },
    );
    assert.deepEqual(
      decideSupervisorAction(
        candidate({ kind: "main", state: "running" }),
        T0 + 60 * MINUTE,
        config,
      ),
      { kind: "none", reason: "interactive" },
    );
  });

  it("does nothing at all when disabled", () => {
    assert.deepEqual(
      decideSupervisorAction(candidate(), T0 + 600 * MINUTE, { ...config, enabled: false }),
      { kind: "none", reason: "disabled" },
    );
  });

  it("judges liveness by activity, not by settle-based counters", () => {
    // A wedged session's `turns`/`usedTokens`/`costUsd` are frozen at their last settle. A row that
    // claims lots of work but has not moved in 20 minutes is exactly the case to reclaim.
    const wedged = candidate({ lastActivityAt: T0, updatedAt: T0, nudges: 2 });
    assert.equal(decideSupervisorAction(wedged, T0 + 20 * MINUTE, config).kind, "reclaim");
  });

  it("falls back to updatedAt for rows written before #126", () => {
    const legacy = candidate({ lastActivityAt: undefined, updatedAt: T0, nudges: 2 });
    assert.equal(decideSupervisorAction(legacy, T0 + 20 * MINUTE, config).kind, "reclaim");
    // `inFlightTools` missing counts as zero, so a legacy idle row is still recoverable.
    assert.equal(decideSupervisorAction(legacy, T0 + 1 * MINUTE, config).kind, "none");
  });
});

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

describe("Session supervisor prose (#126)", () => {
  it("formats idle durations and the wedge reason", () => {
    assert.equal(formatIdleDuration(0), "0m");
    assert.equal(formatIdleDuration(12 * MINUTE), "12m");
    assert.equal(formatIdleDuration(125 * MINUTE), "2h 5m");
    assert.equal(formatIdleDuration(120 * MINUTE), "2h");
    assert.match(describeWedge(20 * MINUTE), /^wedged: idle 20m, no in-flight tool/);
  });

  it("asks the session to report rather than to guess", () => {
    const text = nudgeText(6 * MINUTE);
    assert.match(text, /idle/);
    assert.match(text, /Report your current state/);
    assert.match(text, /reclaimed/);
  });
});

describe("Live work and durability (#126 review P1-1, P0-1)", () => {
  it("treats a live run as work, however silent the stream", () => {
    // A provider stream emits no hook between its edges, so a 20-minute reasoning turn looks idle.
    assert.deepEqual(
      decideSupervisorAction(candidate({ liveRun: true }), T0 + 20 * MINUTE, config),
      { kind: "none", reason: "live-run" },
    );
    assert.equal(
      decideSupervisorAction(candidate({ liveRun: true }), T0 + 20 * MINUTE, config).kind,
      "none",
    );
  });

  it("lets a terminal or missing task be swept, and keeps anything that can still resume", () => {
    assert.equal(taskMayResume("missing"), false, "no task can never settle the row");
    assert.equal(taskMayResume("terminal"), false, "a settled task will not run afterRun again");
    for (const status of ["pending", "running", "waiting", "sleeping", "completing"] as const) {
      assert.equal(taskMayResume(status), true, `${status} can still be resumed or finalised`);
    }
  });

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
