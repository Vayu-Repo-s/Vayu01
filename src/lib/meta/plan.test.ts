import { describe, expect, it } from "vitest";
import { parseMetaAdsCsv } from "./csv";
import { chunk, planImport } from "./plan";
import type { DailyAdRow } from "./types";

const metrics: DailyAdRow["metrics"] = {
  spend: "1",
  impressions: 1,
  reach: 1,
  video_3s_views: 0,
  thruplays: 0,
  video_plays: 0,
  video_p25_views: 0,
  video_p50_views: 0,
  video_p75_views: 0,
  video_p95_views: 0,
  video_p100_views: 0,
  watch_time_sec_total: "0.000",
  outbound_clicks: 0,
  inline_link_clicks: 0,
  landing_page_views: 0,
  add_to_cart: 0,
  purchases: 0,
  purchase_value: "0",
};

const day = (over: Partial<DailyAdRow>): DailyAdRow => ({
  metaCampaignId: "1",
  campaignName: "C",
  metaAdSetId: "10",
  adSetName: "S",
  metaAdId: "100",
  adName: "A",
  date: "2026-12-16",
  metrics,
  raw: null,
  rankings: null,
  ...over,
});

describe("planImport (idempotency)", () => {
  it("dedupes the tree and is deterministic regardless of input order", () => {
    const rows = [
      day({ metaAdId: "101", date: "2026-12-17" }),
      day({ metaAdId: "100", date: "2026-12-17", adName: "A renamed" }),
      day({ metaAdId: "100", date: "2026-12-16" }),
      day({ metaCampaignId: "2", metaAdSetId: "20", metaAdId: "200" }),
    ];
    const a = planImport(rows);
    const b = planImport([...rows].reverse());
    expect(a).toEqual(b);
    if (a.kind !== "ok") throw new Error("expected ok");
    expect(a.campaigns.map((c) => c.metaCampaignId)).toEqual(["1", "2"]);
    expect(a.adSets.map((s) => s.metaAdSetId)).toEqual(["10", "20"]);
    expect(a.ads.map((x) => x.metaAdId)).toEqual(["100", "101", "200"]);
    // Newest day's name wins.
    expect(a.ads[0]?.name).toBe("A renamed");
    expect(a.days.map((d) => `${d.metaAdId}|${d.date}`)).toEqual([
      "100|2026-12-16",
      "100|2026-12-17",
      "101|2026-12-17",
      "200|2026-12-16",
    ]);
  });

  it("never plans the same conflict key twice in one batch", () => {
    const result = planImport([day({}), day({})]);
    expect(result.kind).toBe("conflict");
  });

  it("rejects an ad that appears under two ad sets", () => {
    const result = planImport([day({}), day({ metaAdSetId: "11", date: "2026-12-17" })]);
    expect(result.kind === "conflict" && result.errors[0]).toMatch(/Ad 100 appears under ad sets 10 and 11/);
  });

  it("plans the same writes when the same CSV is imported twice", () => {
    const csv = "Day,Campaign ID,Ad set ID,Ad ID,Amount spent (INR)\n2026-12-16,1,10,100,5\n2026-12-16,1,10,101,6";
    const first = parseMetaAdsCsv({ text: csv, purchaseActionType: "omni_purchase" });
    const second = parseMetaAdsCsv({ text: csv, purchaseActionType: "omni_purchase" });
    if (first.kind !== "ok" || second.kind !== "ok") throw new Error("parse failed");
    expect(planImport(first.rows)).toEqual(planImport(second.rows));
  });

  it("chunks batches", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});
