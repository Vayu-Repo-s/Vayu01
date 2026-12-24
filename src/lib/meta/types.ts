/**
 * Shared shapes for data coming from Meta (Graph API or an Ads Manager CSV
 * export) on its way into campaigns -> ad_sets -> ads -> ad_daily_metrics.
 *
 * Kept free of server-only / path-alias imports so it can be unit tested.
 */

/** Meta's supported purchase action types (workspace_settings.purchase_action_type). */
export const PURCHASE_ACTION_TYPES = ["omni_purchase", "offsite_conversion.fb_pixel_purchase"] as const;
export type PurchaseActionType = (typeof PURCHASE_ACTION_TYPES)[number];

/** Daily metric columns, named exactly like the ad_daily_metrics columns. */
export type DailyMetricValues = {
  /** Decimal string, e.g. "12.3400"; numeric(18,4) in Postgres. */
  spend: string;
  impressions: number;
  reach: number;
  video_3s_views: number;
  thruplays: number;
  video_plays: number;
  video_p25_views: number;
  video_p50_views: number;
  video_p75_views: number;
  video_p95_views: number;
  video_p100_views: number;
  /** Decimal string: avg watch time (s) x video plays. */
  watch_time_sec_total: string;
  outbound_clicks: number;
  inline_link_clicks: number;
  landing_page_views: number;
  add_to_cart: number;
  purchases: number;
  /** Decimal string; numeric(18,4) in Postgres. */
  purchase_value: string;
};

export type MetricColumnName = keyof DailyMetricValues;
export type MetricPatch = Partial<DailyMetricValues>;

export type AdRankings = {
  quality_ranking: string | null;
  engagement_rate_ranking: string | null;
  conversion_rate_ranking: string | null;
};

/** One ad on one day, with the names needed to create the ad tree if missing. */
export type DailyAdRow = {
  metaCampaignId: string;
  campaignName: string;
  metaAdSetId: string;
  adSetName: string;
  metaAdId: string;
  adName: string;
  /** YYYY-MM-DD in the ad account's time zone. */
  date: string;
  /**
   * Only the metrics the source reported. Graph rows carry every column; a
   * CSV carries the columns in its header. Columns left out are not written,
   * so an existing value in ad_daily_metrics is kept instead of zeroed.
   */
  metrics: MetricPatch;
  /** Raw Meta actions / action_values arrays; null when the source has none (CSV), which leaves stored ones untouched. */
  raw: { actions: unknown; actionValues: unknown } | null;
  /** Present only for Graph API rows. */
  rankings: AdRankings | null;
};
