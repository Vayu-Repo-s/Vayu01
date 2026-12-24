import { describe, expect, it } from "vitest";
import { splitRange } from "./dates";

describe("splitRange", () => {
  it("splits an 8-day range into 8 one-day chunks, newest first", () => {
    const chunks = splitRange({ range: { since: "2026-12-14", until: "2026-12-21" }, days: 1 });
    expect(chunks).toHaveLength(8);
    expect(chunks[0]).toEqual({ since: "2026-12-21", until: "2026-12-21" });
    expect(chunks[7]).toEqual({ since: "2026-12-14", until: "2026-12-14" });
    expect(chunks.every((c) => c.since === c.until)).toBe(true);
  });

  it("clips the oldest 2-day chunk at the range start and crosses month ends", () => {
    expect(splitRange({ range: { since: "2026-11-29", until: "2026-12-03" }, days: 2 })).toEqual([
      { since: "2026-12-02", until: "2026-12-03" },
      { since: "2026-11-30", until: "2026-12-01" },
      { since: "2026-11-29", until: "2026-11-29" },
    ]);
  });

  it("returns one chunk for a single day and none for a reversed range", () => {
    expect(splitRange({ range: { since: "2026-12-21", until: "2026-12-21" }, days: 1 })).toEqual([
      { since: "2026-12-21", until: "2026-12-21" },
    ]);
    expect(splitRange({ range: { since: "2026-12-22", until: "2026-12-21" }, days: 1 })).toEqual([]);
  });

  it("treats a zero or fractional size as at least one whole day", () => {
    expect(splitRange({ range: { since: "2026-12-20", until: "2026-12-21" }, days: 0 })).toHaveLength(2);
    expect(splitRange({ range: { since: "2026-12-20", until: "2026-12-21" }, days: 1.9 })).toHaveLength(2);
  });
});
