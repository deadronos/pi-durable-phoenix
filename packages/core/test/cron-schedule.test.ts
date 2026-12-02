import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  nextScheduleTimeMs,
  normalizeScheduleExpression,
  validateScheduleExpression,
} from "@pi-phoenix/core";

describe("cron schedules (#117)", () => {
  it("rejects a day-of-month that the month never has", () => {
    // `0 0 31 2 *` used to pass validation and then send the task through a 527 040-iteration
    // minute-by-minute search before throwing "could not find next occurrence".
    assert.throws(() => validateScheduleExpression("0 0 31 2 *"), /Impossible schedule/);
    assert.throws(() => validateScheduleExpression("0 0 30 2 *"), /Impossible schedule/);
    assert.throws(() => validateScheduleExpression("0 0 31 4,6,9,11 *"), /Impossible schedule/);
  });

  it("accepts a leap day and finds it in the next leap year", () => {
    validateScheduleExpression("0 0 29 2 *");
    // From just after 2027-03-01 the next Feb 29 is 2028-02-29 00:00 local time.
    const from = new Date(2027, 2, 1, 12, 0, 0).getTime();
    const next = nextScheduleTimeMs("0 0 29 2 *", from);
    const when = new Date(next);
    assert.equal(when.getFullYear(), 2028);
    assert.equal(when.getMonth(), 1);
    assert.equal(when.getDate(), 29);
    assert.equal(when.getHours(), 0);
    assert.equal(when.getMinutes(), 0);

    // And the following one is four years later (2029..2031 have no Feb 29).
    const after = nextScheduleTimeMs("0 0 29 2 *", next);
    assert.equal(new Date(after).getFullYear(), 2032);
  });

  it("accepts the calendar-valid neighbours of a rejected value", () => {
    validateScheduleExpression("0 0 31 1 *");
    validateScheduleExpression("0 0 29 2 *");
    validateScheduleExpression("0 0 1 * *");
    validateScheduleExpression("0 0 * 2 *");
    validateScheduleExpression("*/15 * * * *");
    validateScheduleExpression("@daily");
    validateScheduleExpression("@every 30m");
    assert.throws(() => validateScheduleExpression("0 0 31 13 *"), /Out-of-range/);
    assert.throws(() => validateScheduleExpression("not a cron"), /Invalid schedule/);
  });

  it("keeps minute-level semantics for ordinary schedules", () => {
    const base = new Date(2026, 11, 1, 8, 30, 0).getTime();
    const daily = new Date(nextScheduleTimeMs("0 9 * * *", base));
    assert.equal(daily.getHours(), 9);
    assert.equal(daily.getMinutes(), 0);
    assert.equal(daily.getDate(), 1);

    const quarter = new Date(nextScheduleTimeMs("*/15 * * * *", base));
    assert.equal(quarter.getHours(), 8);
    assert.equal(quarter.getMinutes(), 45);

    // Strictly after: asking at exactly 09:00:00 must not return 09:00:00 again.
    const nine = new Date(2026, 11, 1, 9, 0, 0).getTime();
    assert.equal(new Date(nextScheduleTimeMs("0 9 * * *", nine)).getDate(), 2);

    assert.equal(
      nextScheduleTimeMs("@every 15m", base),
      base + 15 * 60_000,
      "interval schedules are unchanged",
    );
    assert.equal(normalizeScheduleExpression("@midnight"), "0 0 * * *");
  });

  it("finds a rare date quickly instead of scanning every minute", () => {
    // 8 years of day-level search; the pre-fix minute scan for the same answer was ~4.2M iterations.
    const from = new Date(2097, 0, 1).getTime();
    const started = performance.now();
    const next = nextScheduleTimeMs("0 0 29 2 *", from);
    const elapsed = performance.now() - started;
    assert.equal(new Date(next).getFullYear(), 2104, "2100 is not a leap year");
    assert.ok(elapsed < 50, `day-level search took ${elapsed.toFixed(1)}ms`);
  });
});
