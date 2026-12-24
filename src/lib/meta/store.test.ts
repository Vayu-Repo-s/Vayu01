import { describe, expect, it } from "vitest";
import { parseMetaAdsCsv } from "./csv";
import { groupByColumns, metricsRow } from "./store";

// Partial export: no impressions, clicks, video or purchase columns at all.
const PARTIAL_CSV = [
  "Day,Campaign name,Campaign ID,Ad set name,Ad set ID,Ad name,Ad ID,Amount spent (INR),Link clicks",
  "2026-12-16,C,111,S,222,A,333,150.25,12",
].join("\n");

describe("partial CSV exports never overwrite existing metrics with zeros", () => {
  it("leaves columns that are not in the file out of the parsed row", () => {
    const result = parseMetaAdsCsv({ text: PARTIAL_CSV, purchaseActionType: "omni_purchase" });
    if (result.kind !== "ok") throw new Error(result.errors.join("\n"));
    const metrics = result.rows[0]?.metrics ?? {};
    expect(metrics).toEqual({ spend: "150.25", inline_link_clicks: 12 });
    expect(result.warnings.some((w) => w.includes("is left unchanged"))).toBe(true);
  });

  it("writes only the columns present, so the upsert keeps the other DB values", () => {
    const result = parseMetaAdsCsv({ text: PARTIAL_CSV, purchaseActionType: "omni_purchase" });
    if (result.kind !== "ok") throw new Error(result.errors.join("\n"));
    const day = result.rows[0];
    if (day === undefined) throw new Error("no row");
    const row = metricsRow({ workspaceId: 1, adId: 9, day, syncedAt: "2026-12-18T00:00:00Z" });
    expect(row).toEqual({
      workspace_id: 1,
      ad_id: 9,
      date: "2026-12-16",
      synced_at: "2026-12-18T00:00:00Z",
      spend: 150.25,
      inline_link_clicks: 12,
    });
    // No zeroed metric and no actions/action_values from a CSV (raw is null).
    for (const column of ["impressions", "purchases", "purchase_value", "video_3s_views", "actions", "action_values"]) {
      expect(row).not.toHaveProperty(column);
    }
  });

  it("writes actions only for API rows that carry them", () => {
    const row = metricsRow({
      workspaceId: 1,
      adId: 9,
      syncedAt: "2026-12-18T00:00:00Z",
      day: {
        metaCampaignId: "1",
        campaignName: "C",
        metaAdSetId: "2",
        adSetName: "S",
        metaAdId: "3",
        adName: "A",
        date: "2026-12-16",
        metrics: { spend: "1", impressions: 0 },
        raw: { actions: [{ action_type: "purchase", value: "1" }], actionValues: null },
        rankings: null,
      },
    });
    expect(row.impressions).toBe(0); // an explicit 0 from Meta is still written
    expect(row.actions).toEqual([{ action_type: "purchase", value: "1" }]);
    expect(row.action_values).toBeNull();
  });

  it("groups rows by key set so one bulk upsert never NULLs a missing key", () => {
    const groups = groupByColumns([
      { a: 1, b: 2 },
      { a: 3 },
      { b: 4, a: 5 },
    ]);
    expect(groups).toEqual([[{ a: 1, b: 2 }, { b: 4, a: 5 }], [{ a: 3 }]]);
  });
});
