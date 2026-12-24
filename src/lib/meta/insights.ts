/**
 * Parse one row of GET /act_<id>/insights?level=ad&time_increment=1 into a
 * DailyAdRow (docs/evaluation-rules.md §2.1 field mapping):
 *   video_3s_views = actions[video_view]
 *   thruplays      = video_thruplay_watched_actions[video_view]
 *   video_plays    = video_play_actions[video_view]
 *   pXX views      = video_pXX_watched_actions[video_view]
 *   watch time     = video_avg_time_watched_actions[video_view] x video_plays
 *   outbound       = outbound_clicks[outbound_click]
 *   purchases      = actions[<purchase_action_type>]           (one type only)
 *   purchase_value = action_values[<purchase_action_type>]
 *   add_to_cart    = actions[<matching add-to-cart type>]
 */
import { z } from "zod";
import { decimalToCount, parseDecimal, watchTimeTotal } from "./numbers";
import type { DailyAdRow, DailyMetricValues, PurchaseActionType } from "./types";

/** Fields requested from the Insights API (kept next to the parser that reads them). */
export const INSIGHTS_FIELDS = [
  "campaign_id",
  "campaign_name",
  "adset_id",
  "adset_name",
  "ad_id",
  "ad_name",
  "date_start",
  "date_stop",
  "spend",
  "impressions",
  "reach",
  "inline_link_clicks",
  "outbound_clicks",
  "actions",
  "action_values",
  "video_play_actions",
  "video_thruplay_watched_actions",
  "video_p25_watched_actions",
  "video_p50_watched_actions",
  "video_p75_watched_actions",
  "video_p95_watched_actions",
  "video_p100_watched_actions",
  "video_avg_time_watched_actions",
  "quality_ranking",
  "engagement_rate_ranking",
  "conversion_rate_ranking",
] as const;

/** Add-to-cart action that matches the workspace's purchase source, so the funnel stays one source. */
const ADD_TO_CART_FOR: Record<PurchaseActionType, string> = {
  omni_purchase: "omni_add_to_cart",
  "offsite_conversion.fb_pixel_purchase": "offsite_conversion.fb_pixel_add_to_cart",
};

const metaId = z.string().regex(/^\d+$/, "expected a numeric Meta id");
const numeric = z.union([z.string(), z.number()]);
const actionStat = z.looseObject({ action_type: z.string(), value: numeric });
const actionList = z.array(actionStat).optional();

export const insightsRowSchema = z.looseObject({
  campaign_id: metaId,
  campaign_name: z.string().optional(),
  adset_id: metaId,
  adset_name: z.string().optional(),
  ad_id: metaId,
  ad_name: z.string().optional(),
  date_start: z.iso.date(),
  date_stop: z.iso.date(),
  spend: numeric.optional(),
  impressions: numeric.optional(),
  reach: numeric.optional(),
  inline_link_clicks: numeric.optional(),
  outbound_clicks: actionList,
  actions: actionList,
  action_values: actionList,
  video_play_actions: actionList,
  video_thruplay_watched_actions: actionList,
  video_p25_watched_actions: actionList,
  video_p50_watched_actions: actionList,
  video_p75_watched_actions: actionList,
  video_p95_watched_actions: actionList,
  video_p100_watched_actions: actionList,
  video_avg_time_watched_actions: actionList,
  quality_ranking: z.string().optional(),
  engagement_rate_ranking: z.string().optional(),
  conversion_rate_ranking: z.string().optional(),
});
export type InsightsRow = z.infer<typeof insightsRowSchema>;

export type InsightsParse = { kind: "ok"; row: DailyAdRow } | { kind: "error"; message: string };

type ActionList = z.infer<typeof actionList>;

class InvalidNumberError extends Error {}

function decimal(raw: unknown, field: string): string {
  const parsed = parseDecimal(raw);
  switch (parsed.kind) {
    case "ok":
      return parsed.value;
    case "empty":
      return "0";
    case "invalid":
      throw new InvalidNumberError(`${field}: "${parsed.raw}" is not a non-negative number`);
    default: {
      const unreachable: never = parsed;
      return unreachable;
    }
  }
}

/** Sum of `value` for one action_type (Meta normally sends at most one entry per type). */
function actionDecimal(list: ActionList, actionType: string, field: string): string {
  const matches = (list ?? []).filter((a) => a.action_type === actionType);
  if (matches.length === 0) return "0";
  if (matches.length === 1) return decimal(matches[0]?.value, field);
  return String(matches.reduce((sum, a) => sum + Number(decimal(a.value, field)), 0));
}

function actionCount(list: ActionList, actionType: string, field: string): number {
  return decimalToCount(actionDecimal(list, actionType, field));
}

export function parseInsightsRow({
  raw,
  purchaseActionType,
}: {
  raw: unknown;
  purchaseActionType: PurchaseActionType;
}): InsightsParse {
  const parsed = insightsRowSchema.safeParse(raw);
  if (!parsed.success) {
    return { kind: "error", message: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  }
  const r = parsed.data;
  if (r.date_start !== r.date_stop) {
    return { kind: "error", message: `ad ${r.ad_id}: expected a single day, got ${r.date_start}..${r.date_stop}` };
  }

  try {
    const videoPlays = actionCount(r.video_play_actions, "video_view", "video_play_actions");
    const metrics: DailyMetricValues = {
      spend: decimal(r.spend, "spend"),
      impressions: decimalToCount(decimal(r.impressions, "impressions")),
      reach: decimalToCount(decimal(r.reach, "reach")),
      video_3s_views: actionCount(r.actions, "video_view", "actions.video_view"),
      thruplays: actionCount(r.video_thruplay_watched_actions, "video_view", "video_thruplay_watched_actions"),
      video_plays: videoPlays,
      video_p25_views: actionCount(r.video_p25_watched_actions, "video_view", "video_p25_watched_actions"),
      video_p50_views: actionCount(r.video_p50_watched_actions, "video_view", "video_p50_watched_actions"),
      video_p75_views: actionCount(r.video_p75_watched_actions, "video_view", "video_p75_watched_actions"),
      video_p95_views: actionCount(r.video_p95_watched_actions, "video_view", "video_p95_watched_actions"),
      video_p100_views: actionCount(r.video_p100_watched_actions, "video_view", "video_p100_watched_actions"),
      watch_time_sec_total: watchTimeTotal(
        actionDecimal(r.video_avg_time_watched_actions, "video_view", "video_avg_time_watched_actions"),
        videoPlays,
      ),
      outbound_clicks: actionCount(r.outbound_clicks, "outbound_click", "outbound_clicks"),
      inline_link_clicks: decimalToCount(decimal(r.inline_link_clicks, "inline_link_clicks")),
      landing_page_views: actionCount(r.actions, "landing_page_view", "actions.landing_page_view"),
      add_to_cart: actionCount(r.actions, ADD_TO_CART_FOR[purchaseActionType], "actions.add_to_cart"),
      purchases: actionCount(r.actions, purchaseActionType, "actions.purchase"),
      purchase_value: actionDecimal(r.action_values, purchaseActionType, "action_values.purchase"),
    };

    return {
      kind: "ok",
      row: {
        metaCampaignId: r.campaign_id,
        campaignName: r.campaign_name ?? r.campaign_id,
        metaAdSetId: r.adset_id,
        adSetName: r.adset_name ?? r.adset_id,
        metaAdId: r.ad_id,
        adName: r.ad_name ?? r.ad_id,
        date: r.date_start,
        metrics,
        raw: { actions: r.actions ?? null, actionValues: r.action_values ?? null },
        rankings: {
          quality_ranking: r.quality_ranking ?? null,
          engagement_rate_ranking: r.engagement_rate_ranking ?? null,
          conversion_rate_ranking: r.conversion_rate_ranking ?? null,
        },
      },
    };
  } catch (error) {
    if (error instanceof InvalidNumberError) return { kind: "error", message: `ad ${r.ad_id} ${r.date_start}: ${error.message}` };
    throw error;
  }
}
