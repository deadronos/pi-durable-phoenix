/**
 * Cron schedule parsing, validation and next-occurrence search (#117).
 *
 * Lives in `core` because three things need the same answer: the agent's cron task, the
 * `cron_add` tool and the telegram `/cron` listing. Two properties matter here:
 *
 * - **Impossible dates are rejected up front.** `0 0 31 2 *` is not a schedule: February has no
 *   31st. The old minute-by-minute search simply walked 366 days (527 040 iterations of
 *   `Date` arithmetic) and then threw, synchronously, inside a task phase.
 * - **The search is by day, not by minute.** A day-level filter costs at most a few thousand cheap
 *   iterations even for `0 0 29 2 *`, which only matches in leap years.
 */

export const INTERVAL_RE = /^@every\s+(\d+)\s*(s|m|h|d)$/i;

/** Days a month can have; February counts 29 because a leap year exists. */
const MAX_DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/** Eight years: the longest gap between two `0 0 29 2 *` occurrences (e.g. 2096 → 2104). */
const MAX_SEARCH_DAYS = 366 * 8;

type ParsedSchedule = {
  minutes: Set<number>;
  hours: Set<number>;
  doms: Set<number>;
  months: Set<number>;
  dows: Set<number>;
};

/** Parsed schedules keyed by expression; bounded, because expressions come from user input. */
const parseCache = new Map<string, ParsedSchedule>();
const PARSE_CACHE_LIMIT = 32;

export function parseCronField(field: string, min: number, max: number): Set<number> {
  const result = new Set<number>();
  const parts = field.split(",");

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) throw new Error(`Empty cron field segment in "${field}"`);

    const [rangeRaw, stepRaw] = part.split("/");
    if (rangeRaw === undefined) throw new Error(`Invalid cron segment "${part}"`);

    const step = stepRaw !== undefined ? Number.parseInt(stepRaw, 10) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step "${stepRaw}" in "${part}"`);
    }

    let start: number;
    let end: number;
    if (rangeRaw === "*") {
      start = min;
      end = max;
    } else if (rangeRaw.includes("-")) {
      const [aRaw, bRaw] = rangeRaw.split("-");
      start = Number.parseInt(aRaw ?? "", 10);
      end = Number.parseInt(bRaw ?? "", 10);
    } else {
      start = Number.parseInt(rangeRaw, 10);
      end = stepRaw !== undefined ? max : start;
    }

    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < min ||
      end > max ||
      start > end
    ) {
      throw new Error(`Out-of-range cron value "${part}" (expected ${min}-${max})`);
    }

    for (let v = start; v <= end; v += step) {
      result.add(v);
    }
  }

  return result;
}

/** `@hourly`/`@daily`/`@midnight`/`@weekly` expand to their 5-field form; anything else is kept. */
export function normalizeScheduleExpression(schedule: string): string {
  const trimmed = schedule.trim();
  if (trimmed === "@hourly") return "0 * * * *";
  if (trimmed === "@daily" || trimmed === "@midnight") return "0 0 * * *";
  if (trimmed === "@weekly") return "0 0 * * 0";
  return trimmed;
}

function parseSchedule(schedule: string): ParsedSchedule {
  const normalized = normalizeScheduleExpression(schedule);
  const cached = parseCache.get(normalized);
  if (cached !== undefined) return cached;

  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid schedule "${schedule}". Expected 5-field cron (e.g. "0 9 * * *"), @hourly/@daily/@weekly, or "@every 30m".`,
    );
  }

  const parsed: ParsedSchedule = {
    minutes: parseCronField(fields[0]!, 0, 59),
    hours: parseCronField(fields[1]!, 0, 23),
    doms: parseCronField(fields[2]!, 1, 31),
    months: parseCronField(fields[3]!, 1, 12),
    dows: new Set([...parseCronField(fields[4]!, 0, 7)].map((d) => (d === 7 ? 0 : d))),
  };

  const possible = [...parsed.doms].some((dom) =>
    [...parsed.months].some((month) => dom <= (MAX_DAYS_IN_MONTH[month - 1] ?? 0)),
  );
  if (!possible) {
    throw new Error(
      `Impossible schedule "${schedule}": no day-of-month ${[...parsed.doms].join(",")} exists in month(s) ${[...parsed.months].join(",")}.`,
    );
  }

  if (parseCache.size >= PARSE_CACHE_LIMIT) {
    const oldest = parseCache.keys().next();
    if (!oldest.done) parseCache.delete(oldest.value);
  }
  parseCache.set(normalized, parsed);
  return parsed;
}

export function validateScheduleExpression(schedule: string): void {
  const trimmed = schedule.trim();
  if (INTERVAL_RE.test(trimmed)) {
    const match = INTERVAL_RE.exec(trimmed)!;
    const count = Number.parseInt(match[1]!, 10);
    if (count <= 0) throw new Error("Interval must be positive.");
    return;
  }
  // Parsing includes the calendar check: a schedule that cannot ever fire is not valid.
  parseSchedule(trimmed);
}

export function nextScheduleTimeMs(schedule: string, fromMs: number): number {
  const trimmed = schedule.trim();
  const intervalMatch = INTERVAL_RE.exec(trimmed);
  if (intervalMatch !== null) {
    const amount = Number.parseInt(intervalMatch[1]!, 10);
    const unit = intervalMatch[2]!.toLowerCase();
    const mult =
      unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    return fromMs + Math.max(1_000, amount * mult);
  }

  const { minutes, hours, doms, months, dows } = parseSchedule(trimmed);
  const sortedMinutes = [...minutes].toSorted((a, b) => a - b);
  const sortedHours = [...hours].toSorted((a, b) => a - b);

  // The next whole minute strictly after `fromMs`.
  const earliest = new Date(fromMs);
  earliest.setSeconds(0, 0);
  earliest.setMinutes(earliest.getMinutes() + 1);
  const earliestMs = earliest.getTime();

  const day = new Date(earliestMs);
  day.setHours(0, 0, 0, 0);

  for (let i = 0; i < MAX_SEARCH_DAYS; i++) {
    if (months.has(day.getMonth() + 1) && doms.has(day.getDate()) && dows.has(day.getDay())) {
      for (const hour of sortedHours) {
        for (const minute of sortedMinutes) {
          const candidate = new Date(day);
          candidate.setHours(hour, minute, 0, 0);
          if (candidate.getTime() >= earliestMs) return candidate.getTime();
        }
      }
    }
    day.setDate(day.getDate() + 1);
  }

  throw new Error(`Could not find next occurrence within 8 years for "${schedule}"`);
}
