import { describe, expect, it } from "vitest";
import { parseInsightsRow } from "./insights";

const base = {
  campaign_id: "111",
  campaign_name: "Spring",
  adset_id: "222",
  adset_name: "Broad",
  ad_id: "333",
  ad_name: "Hook A",
  date_start: "2026-12-17",
  date_stop: "2026-12-17",
  spend: "123.45",
  impressions: "10000",
  reach: "8000",
  inline_link_clicks: "150",
  outbound_clicks: [{ action_type: "outbound_click", value: "120" }],
  actions: [
    { action_type: "video_view", value: "3000" },
    { action_type: "landing_page_view", value: "90" },
    { action_type: "omni_add_to_cart", value: "20" },
    { action_type: "offsite_conversion.fb_pixel_add_to_cart", value: "18" },
    { action_type: "omni_purchase", value: "5" },
    { action_type: "offsite_conversion.fb_pixel_purchase", value: "4" },
    { action_type: "purchase", value: "5" },
  ],
  action_values: [
    { action_type: "omni_purchase", value: "499.50" },
    { action_type: "offsite_conversion.fb_pixel_purchase", value: "400" },
  ],
  video_play_actions: [{ action_type: "video_view", value: "6000" }],
  video_thruplay_watched_actions: [{ action_type: "video_view", value: "900" }],
  video_p25_watched_actions: [{ action_type: "video_view", value: "2500" }],
  video_p50_watched_actions: [{ action_type: "video_view", value: "1500" }],
  video_p75_watched_actions: [{ action_type: "video_view", value: "1000" }],
  video_p95_watched_actions: [{ action_type: "video_view", value: "700" }],
  video_p100_watched_actions: [{ action_type: "video_view", value: "600" }],
  video_avg_time_watched_actions: [{ action_type: "video_view", value: "4.5" }],
  quality_ranking: "ABOVE_AVERAGE",
  engagement_rate_ranking: "AVERAGE",
  conversion_rate_ranking: "BELOW_AVERAGE_35",
};

describe("parseInsightsRow", () => {
  it("maps Meta fields to ad_daily_metrics columns (evaluation-rules §2.1)", () => {
    const result = parseInsightsRow({ raw: base, purchaseActionType: "omni_purchase" });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.row).toMatchObject({
      metaCampaignId: "111",
      metaAdSetId: "222",
      metaAdId: "333",
      adName: "Hook A",
      date: "2026-12-17",
      rankings: {
        quality_ranking: "ABOVE_AVERAGE",
        engagement_rate_ranking: "AVERAGE",
        conversion_rate_ranking: "BELOW_AVERAGE_35",
      },
    });
    expect(result.row.metrics).toEqual({
      spend: "123.45",
      impressions: 10000,
      reach: 8000,
      video_3s_views: 3000,
      thruplays: 900,
      video_plays: 6000,
      video_p25_views: 2500,
      video_p50_views: 1500,
      video_p75_views: 1000,
      video_p95_views: 700,
      video_p100_views: 600,
      watch_time_sec_total: "27000.000",
      outbound_clicks: 120,
      inline_link_clicks: 150,
      landing_page_views: 90,
      add_to_cart: 20,
      purchases: 5,
      purchase_value: "499.50",
    });
    expect(result.row.raw?.actions).toEqual(base.actions);
  });

  it("counts purchases from exactly one action type (no double counting)", () => {
    const result = parseInsightsRow({ raw: base, purchaseActionType: "offsite_conversion.fb_pixel_purchase" });
    if (result.kind !== "ok") throw new Error(result.message);
    expect(result.row.metrics.purchases).toBe(4);
    expect(result.row.metrics.purchase_value).toBe("400");
    expect(result.row.metrics.add_to_cart).toBe(18);
  });

  it("defaults missing metrics to zero", () => {
    const result = parseInsightsRow({
      raw: { campaign_id: "1", adset_id: "2", ad_id: "3", date_start: "2026-12-01", date_stop: "2026-12-01" },
      purchaseActionType: "omni_purchase",
    });
    if (result.kind !== "ok") throw new Error(result.message);
    expect(result.row.metrics.spend).toBe("0");
    expect(result.row.metrics.video_3s_views).toBe(0);
    expect(result.row.metrics.watch_time_sec_total).toBe("0.000");
    expect(result.row.adName).toBe("3");
  });

  it("rejects multi-day rows, bad ids and negative numbers", () => {
    expect(parseInsightsRow({ raw: { ...base, date_stop: "2026-12-18" }, purchaseActionType: "omni_purchase" }).kind).toBe("error");
    expect(parseInsightsRow({ raw: { ...base, ad_id: "1.2E+16" }, purchaseActionType: "omni_purchase" }).kind).toBe("error");
    expect(parseInsightsRow({ raw: { ...base, spend: "-3" }, purchaseActionType: "omni_purchase" }).kind).toBe("error");
    expect(parseInsightsRow({ raw: "nope", purchaseActionType: "omni_purchase" }).kind).toBe("error");
  });
});
