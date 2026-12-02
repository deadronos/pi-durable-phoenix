export type BudgetCounter = {
  tokens: number;
  usd: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  inputUsd: number;
  outputUsd: number;
  cacheReadUsd: number;
  cacheWriteUsd: number;
};

export type BudgetWindow = { start: number; end: number };

export type BudgetSample = {
  window: BudgetWindow;
  trackedSince: number;
  sampledAt: number;
  counters: Record<string, BudgetCounter>;
  total: BudgetCounter;
  unknownPricing: boolean;
};

const DAY = 86_400_000;
const empty = (): BudgetCounter => ({
  tokens: 0,
  usd: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  inputUsd: 0,
  outputUsd: 0,
  cacheReadUsd: 0,
  cacheWriteUsd: 0,
});

export function budgetWindow(now: number, timezone: string, resetDay = 1): BudgetWindow {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const [year, month, day] = format.format(now).split("-").map(Number);
  const localMonth = (month ?? 1) - 1 - ((day ?? 1) < resetDay ? 1 : 0);

  const boundary = (offset: number): number => {
    const utc = Date.UTC(year ?? 1970, localMonth + offset, resetDay);
    const date = new Date(utc).toISOString().slice(0, 10);
    // Find the first instant on the billing date in this zone. It may have a different
    // UTC offset at each end of the window, or skip midnight at a timezone transition.
    let low = utc - DAY;
    let high = utc + DAY;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if (format.format(mid) < date) low = mid;
      else high = mid;
    }
    return high;
  };

  return { start: boundary(0), end: boundary(1) };
}

const counterFields = [
  "tokens",
  "usd",
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "inputUsd",
  "outputUsd",
  "cacheReadUsd",
  "cacheWriteUsd",
] as const;

export function measureBudget(
  previous: BudgetSample | null,
  counters: Record<string, BudgetCounter>,
  window: BudgetWindow,
  now: number,
): BudgetSample {
  if (
    previous === null ||
    previous.window.start !== window.start ||
    previous.window.end !== window.end
  ) {
    return {
      window,
      counters,
      trackedSince: now,
      sampledAt: now,
      total: empty(),
      unknownPricing: false,
    };
  }

  const total = { ...previous.total };
  let unknownPricing = previous.unknownPricing;
  for (const [key, usage] of Object.entries(counters)) {
    const baseline = previous.counters[key] ?? empty();
    for (const field of counterFields) {
      // A store restore or counter reset gives no trustworthy delta for that bucket.
      total[field] += Math.max(0, usage[field] - baseline[field]);
    }
    if (usage.tokens > baseline.tokens && usage.usd <= baseline.usd) unknownPricing = true;
  }
  return { ...previous, counters, sampledAt: now, total, unknownPricing };
}
