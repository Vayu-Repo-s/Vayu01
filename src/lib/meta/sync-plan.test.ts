import { describe, expect, it } from "vitest";
import { addDays } from "./dates";
import { planSyncDays, syncWindow, TODAY_FRESH_MS, type SyncedDay } from "./sync-plan";

const KOLKATA = "Asia/Kolkata";
/** 26 December, 15:30 in Kolkata. */
const NOW = new Date("2026-12-26T10:00:00Z");
const TODAY = "2026-12-26";

const plan = (over: Partial<Parameters<typeof planSyncDays>[0]> = {}) =>
  planSyncDays({ mode: "backfill", now: NOW, timeZone: KOLKATA, syncDays: 7, settlingDays: 7, synced: [], ...over });

/** `count` days ending at `until`, all read at `syncedAt`. */
const read = ({ until = TODAY, count, syncedAt }: { until?: string; count: number; syncedAt: Date }): SyncedDay[] =>
  Array.from({ length: count }, (_, i) => ({ date: addDays(until, -i), syncedAt }));

describe("syncWindow", () => {
  it.each([
    [1, "2026-12-26"],
    [7, "2026-12-20"],
    [30, "2026-11-27"],
    [365, "2025-12-27"],
  ])("covers exactly %i days, today included", (syncDays, since) => {
    expect(syncWindow({ now: NOW, timeZone: KOLKATA, syncDays })).toEqual({ since, until: TODAY });
  });

  it("uses the ad account's day, not the UTC day", () => {
    const lateUtc = new Date("2026-12-26T20:00:00Z");
    expect(syncWindow({ now: lateUtc, timeZone: KOLKATA, syncDays: 1 }).until).toBe("2026-12-27");
    expect(syncWindow({ now: lateUtc, timeZone: null, syncDays: 1 }).until).toBe("2026-12-26");
  });
});

describe("planSyncDays", () => {
  it("reads the whole window on a first sync, newest first", () => {
    expect(plan()).toEqual(["2026-12-26", "2026-12-25", "2026-12-24", "2026-12-23", "2026-12-22", "2026-12-21", "2026-12-20"]);
  });

  it("reads only the 23 missing days when 7 days grow to 30 on the same day", () => {
    const synced = read({ count: 7, syncedAt: new Date(NOW.getTime() - 10 * 60_000) });
    const days = plan({ syncDays: 30, synced });
    expect(days).toHaveLength(23);
    expect(days[0]).toBe("2026-12-19");
    expect(days.at(-1)).toBe("2026-11-27");
  });

  it("reads today first once its last read is over 15 minutes old, even when only missing days are due", () => {
    const readAgo = (ms: number) => plan({ syncDays: 30, synced: read({ count: 7, syncedAt: new Date(NOW.getTime() - ms) }) });
    expect(readAgo(TODAY_FRESH_MS)).toHaveLength(23);
    const stale = readAgo(TODAY_FRESH_MS + 1);
    expect(stale).toHaveLength(24);
    expect(stale.slice(0, 2)).toEqual([TODAY, "2026-12-19"]);
  });

  it("refreshes a day that left the window until it settles, and never one it didn't read", () => {
    // 19 December left the 7-day window today; it was last read yesterday, on its 6th day.
    const synced = read({ until: "2026-12-25", count: 7, syncedAt: new Date("2026-12-25T10:00:00Z") });
    const days = plan({ synced });
    expect(days).toHaveLength(8);
    expect(days.at(-1)).toBe("2026-12-19");
    const next = [...synced.filter((d) => !days.includes(d.date)), ...days.map((date) => ({ date, syncedAt: NOW }))];
    const tomorrow = plan({ synced: next, now: new Date("2026-12-27T10:00:00Z") });
    expect(tomorrow.at(-1)).toBe("2026-12-20");
    expect(tomorrow).not.toContain("2026-12-19");
  });

  it("keeps refreshing with a 1-day window and long settling, and catches up after a long pause", () => {
    const yesterday = [{ date: "2026-12-25", syncedAt: new Date("2026-12-25T10:00:00Z") }];
    expect(plan({ syncDays: 1, synced: yesterday })).toEqual([TODAY, "2026-12-25"]);
    const paused = [{ date: "2026-10-01", syncedAt: new Date("2026-10-02T10:00:00Z") }];
    expect(plan({ syncDays: 1, settlingDays: 28, synced: paused })).toEqual([TODAY, "2026-10-01"]);
  });

  it("reads only today when everything was already read today", () => {
    const synced = read({ count: 30, syncedAt: new Date(NOW.getTime() - 60 * 60_000) });
    expect(plan({ syncDays: 30, synced })).toEqual([TODAY]);
  });

  it("the next day reads the new day and the unsettled ones, never a settled one", () => {
    // Everything up to yesterday was read yesterday.
    const synced = read({ until: "2026-12-25", count: 29, syncedAt: new Date("2026-12-25T10:00:00Z") });
    // 18 Dec was read on its 7th day after: settled. 19 Dec on its 6th: not yet.
    expect(plan({ syncDays: 30, synced })).toEqual([
      "2026-12-26", "2026-12-25", "2026-12-24", "2026-12-23", "2026-12-22", "2026-12-21", "2026-12-20", "2026-12-19",
    ]);
  });

  it("refreshes an old day that was last read before it settled, then never again", () => {
    const old = "2026-12-05";
    const rest = read({ count: 30, syncedAt: NOW }).filter((d) => d.date !== old);
    const lastReadOn = (syncedAt: string) => plan({ syncDays: 30, synced: [...rest, { date: old, syncedAt: new Date(syncedAt) }] });
    expect(lastReadOn("2026-12-11T10:00:00Z")).toEqual([old]);
    expect(lastReadOn("2026-12-12T10:00:00Z")).toEqual([TODAY]);
  });

  it("decides 'read today' and 'settled' in the ad account's time zone", () => {
    const others = read({ until: "2026-12-25", count: 6, syncedAt: NOW });
    // 18:29 UTC is still 25 December in Kolkata, 18:31 UTC is already the 26th.
    const early = [{ date: TODAY, syncedAt: NOW }, ...others.map((d) => (d.date === "2026-12-24" ? { ...d, syncedAt: new Date("2026-12-25T18:29:00Z") } : d))];
    const late = [{ date: TODAY, syncedAt: NOW }, ...others.map((d) => (d.date === "2026-12-24" ? { ...d, syncedAt: new Date("2026-12-25T18:31:00Z") } : d))];
    expect(plan({ synced: early })).toEqual(["2026-12-24"]);
    expect(plan({ synced: late })).toEqual([TODAY]);
  });

  it("fills holes left by a backfill that stopped, without reading the newer days again", () => {
    const synced = read({ count: 40, syncedAt: NOW });
    const days = plan({ syncDays: 90, synced });
    expect(days).toHaveLength(50);
    expect(days[0]).toBe("2026-11-16");
  });

  it("never treats a day read while it was running as settled, even with 0 settling days", () => {
    const synced = [{ date: "2026-12-25", syncedAt: new Date("2026-12-25T10:00:00Z") }, { date: "2026-12-24", syncedAt: new Date("2026-12-25T10:00:00Z") }];
    expect(plan({ syncDays: 3, settlingDays: 0, synced })).toEqual([TODAY, "2026-12-25"]);
  });

  it("ignores settled days outside the window and reads just today in hot mode", () => {
    const outside = read({ until: "2026-12-10", count: 5, syncedAt: new Date("2026-12-17T10:00:00Z") });
    expect(plan({ synced: outside })).toHaveLength(7);
    expect(plan({ mode: "hot" })).toEqual([TODAY]);
  });
});
