import { addDays, dateInTimeZone, type DateRange } from "./dates";

/**
 * Smart Sync: which days a Meta sync has to read. Pure, so every rule is
 * unit tested. Days are calendar days in the ad account's time zone.
 */

/** The widest sync window a workspace can choose (also a CHECK in Migration 31). */
export const MAX_SYNC_DAYS = 365;

/** Today's numbers read this recently still count as current. */
export const TODAY_FRESH_MS = 15 * 60 * 1000;

export type InsightsSyncMode = "hot" | "backfill";

/** A day already read from Meta, with the time that read started. */
export type SyncedDay = { date: string; syncedAt: Date };

/** The last `syncDays` days, today included: 7 is today and the 6 days before. */
export function syncWindow({
  now,
  timeZone,
  syncDays,
}: {
  now: Date;
  timeZone: string | null;
  syncDays: number;
}): DateRange {
  const today = dateInTimeZone({ instant: now, timeZone });
  return { since: addDays(today, 1 - syncDays), until: today };
}

/**
 * The days to read, newest first.
 *
 * hot: today only. backfill:
 *  - today, unless it was read within TODAY_FRESH_MS and other days are due.
 *    So a sync never looks newer than today's numbers, and widening the window
 *    right after a sync reads only the missing days;
 *  - every other day of the window that was never read;
 *  - every day last read on an earlier day, before its conversions settled
 *    (`settlingDays` after the day itself). This includes days that have since
 *    left the window, or their late conversions would be lost.
 * A settled day is never read again. `synced` may reach back further than the
 * window; a day before the window that was never read stays unread.
 */
export function planSyncDays({
  mode,
  now,
  timeZone,
  syncDays,
  settlingDays,
  synced,
}: {
  mode: InsightsSyncMode;
  now: Date;
  timeZone: string | null;
  syncDays: number;
  settlingDays: number;
  synced: readonly SyncedDay[];
}): string[] {
  const { since, until: today } = syncWindow({ now, timeZone, syncDays });
  switch (mode) {
    case "hot":
      return [today];
    case "backfill": {
      // At least 1: a day read while it was still running is never final.
      const settling = Math.max(settlingDays, 1);
      const readAt = new Map(synced.map((day) => [day.date, day.syncedAt]));
      const oldest = synced.reduce((min, day) => (day.date < min ? day.date : min), since);
      const others: string[] = [];
      for (let day = addDays(today, -1); day >= oldest; day = addDays(day, -1)) {
        const syncedAt = readAt.get(day);
        if (syncedAt === undefined) {
          if (day >= since) others.push(day);
          continue;
        }
        const lastRead = dateInTimeZone({ instant: syncedAt, timeZone });
        if (lastRead < addDays(day, settling) && lastRead < today) others.push(day);
      }
      const todayReadAt = readAt.get(today);
      const todayIsFresh = todayReadAt !== undefined && now.getTime() - todayReadAt.getTime() <= TODAY_FRESH_MS;
      return todayIsFresh && others.length > 0 ? others : [today, ...others];
    }
    default: {
      const unreachable: never = mode;
      throw new Error(`Unknown sync mode: ${String(unreachable)}`);
    }
  }
}
