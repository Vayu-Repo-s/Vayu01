/** Date helpers. Meta reports days in the ad account's time zone, not UTC. */

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Calendar date (YYYY-MM-DD) of `instant` in `timeZone`. Falls back to UTC for unknown zones. */
export function dateInTimeZone({ instant, timeZone }: { instant: Date; timeZone: string | null }): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timeZone ?? "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(instant);
  } catch {
    return instant.toISOString().slice(0, 10);
  }
}

export function addDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export type InsightsSyncMode = "hot" | "backfill";
export type DateRange = { since: string; until: string };

/**
 * hot: today only. backfill: the attribution-settling window up to and
 * including today (Meta keeps restating recent days as conversions attribute).
 */
export function insightsRange({
  mode,
  now,
  timeZone,
  settlingDays,
}: {
  mode: InsightsSyncMode;
  now: Date;
  timeZone: string | null;
  settlingDays: number;
}): DateRange {
  const today = dateInTimeZone({ instant: now, timeZone });
  switch (mode) {
    case "hot":
      return { since: today, until: today };
    case "backfill":
      return { since: addDays(today, -Math.max(settlingDays, 1)), until: today };
    default: {
      const unreachable: never = mode;
      throw new Error(`Unknown sync mode: ${String(unreachable)}`);
    }
  }
}

/**
 * `range` cut into consecutive pieces of at most `days` days, newest first
 * (so today's numbers land first). A reversed range gives no pieces.
 */
export function splitRange({ range, days }: { range: DateRange; days: number }): DateRange[] {
  const step = Math.max(1, Math.floor(days));
  const pieces: DateRange[] = [];
  for (let until = range.until; until >= range.since; until = addDays(until, -step)) {
    const since = addDays(until, -(step - 1));
    pieces.push({ since: since < range.since ? range.since : since, until });
  }
  return pieces;
}
