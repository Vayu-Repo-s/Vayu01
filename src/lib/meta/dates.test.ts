import { describe, expect, it } from "vitest";
import { addDays, dateInTimeZone } from "./dates";

describe("dateInTimeZone", () => {
  const instant = new Date("2026-12-18T20:00:00Z");
  it("gives the calendar day of the ad account's time zone", () => {
    expect(dateInTimeZone({ instant, timeZone: "Asia/Kolkata" })).toBe("2026-12-19");
    expect(dateInTimeZone({ instant, timeZone: "America/Los_Angeles" })).toBe("2026-12-18");
  });
  it("falls back to UTC for a missing or unknown zone", () => {
    expect(dateInTimeZone({ instant, timeZone: null })).toBe("2026-12-18");
    expect(dateInTimeZone({ instant, timeZone: "Mars/Olympus" })).toBe("2026-12-18");
  });
});

describe("addDays", () => {
  it("crosses month and year ends", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-03-01", -1)).toBe("2028-02-29");
  });
});
