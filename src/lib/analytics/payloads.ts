import "server-only";
import type { NextResponse } from "next/server";
import { z } from "zod";
import { apiError } from "@/lib/api/http";
import { Constants } from "@/lib/supabase/database.types";
import { isPeepPath } from "@/lib/avatars/peeps";
import { avatarUrlSchema } from "@/lib/validation/avatar";

/**
 * Zod schemas for the analytics RPCs of migration
 * 20261218163425_scoreboard_analytics_rpcs, with the Operations metrics of
 * migration 20261219052038_operations_briefs and the editor card fields
 * (level, avatar_url) of migration 20261219151322_editor_profile_fields.
 * The RPCs return jsonb; these
 * check its shape at the boundary. Ratios are NULL when their denominator
 * is 0 (docs/evaluation-rules.md §1), so every rate and score is nullable.
 *
 * The editor payload is a strict object: an unexpected key (for example a
 * financial field added to the RPC by mistake) fails the parse and the
 * route answers 500 instead of leaking it.
 */

export const storedAvatar = z.union([avatarUrlSchema, z.string().refine(isPeepPath)]).nullable();
const num = z.number();
const rate = z.number().nullable();
const count = z.number().int().nonnegative();
const isoDate = z.iso.date();
/** Editor card fields. notes is Owner/Admin metadata and is never in a payload. */
const cardFields = {
  level: z.enum(Constants.public.Enums.editor_level),
  /** An https:// link or an uploaded avatar path, as the editors CHECK allows. */
  avatar_url: storedAvatar,
};

export const TIERS = ["excellent", "strong", "needs_coaching", "insufficient_data"] as const;
/** Owner tag: may use spend qualification and the win rule. */
export const DIAGNOSTIC_TAGS = ["fix_hook", "fix_body", "fix_cta_or_lp", "winner_iterate", "testing_low_spend", "low_data"] as const;
/** Editor tag: craft only (impressions, 3s views, hook, hold, CTR), so it reveals no financial comparison. */
export const CRAFT_TAGS = ["low_data", "fix_hook", "fix_body", "fix_cta_or_lp", "strong_craft"] as const;
export const QUADRANTS = ["a_player", "slow_winner", "fast_grinder", "at_risk"] as const;
const role = z.enum(["full", "hook", "body", "cta"]);

const tier = z.enum(TIERS);
const diagnosticTag = z.enum(DIAGNOSTIC_TAGS);
const craftTag = z.enum(CRAFT_TAGS);

const periodFields = {
  date_from: isoDate,
  date_to: isoDate,
  settling_since: isoDate.nullable(),
  attribution_settling: z.boolean().nullable(),
};

const ownerHeader = {
  workspace_id: z.number().int().positive(),
  ...periodFields,
  product_id: z.number().int().positive().nullable(),
  role: role.nullable(),
  /** The one currency of every summed amount; NULL when no ad had money in the period. */
  currency: z.string().regex(/^[A-Z]{3}$/).nullable(),
};

/**
 * Operations metrics over the briefs approved in the period
 * (docs/evaluation-rules.md §3). Every average and rate is NULL when it has
 * no brief to average; no financial input, so the editor sees it too.
 */
export const operationsSchema = z.strictObject({
  completed_briefs: count,
  avg_revisions: rate,
  first_pass_approval_rate_pct: rate,
  avg_response_hours: rate,
  avg_creation_hours: rate,
  avg_revision_hours: rate,
  on_time_delivery_rate_pct: rate,
});
export type Operations = z.infer<typeof operationsSchema>;

/** One editor's weighted rollup (Owner/Admin only: holds financial fields). */
export const editorRollupSchema = z.strictObject({
  editor_id: z.number().int().positive(),
  display_name: z.string(),
  ...cardFields,
  is_active: z.boolean(),
  ads_count: count,
  spend: num,
  impressions: num,
  purchases: num,
  purchase_value: num,
  editor_roas: rate,
  target_achievement_pct: rate,
  cpa: rate,
  hook_rate_pct: rate,
  hold_rate_pct: rate,
  outbound_ctr_pct: rate,
  lp_atc_rate_pct: rate,
  outbound_cpc: rate,
  cpm: rate,
  total_units: count,
  qualified_units: count,
  winning_units: count,
  win_rate_pct: rate,
  winning_spend: num,
  is_low_data: z.boolean(),
  low_data: z.strictObject({ spend: z.boolean(), hook: z.boolean(), hold: z.boolean(), tier: z.boolean() }),
  operations: operationsSchema,
  /** Distinct briefs approved in the period (§3.4). */
  approved_videos: count,
  creative_score: rate,
  operations_score: rate,
  /** Output Volume (§3.4); NULL without a target or eligible brief. */
  volume_score: rate,
  overall_score: rate,
  matrix_quadrant: z.enum(QUADRANTS).nullable(),
  tier,
  rank: z.number().int().positive().nullable(),
});

const teamTotalsSchema = z.strictObject({
  ads_count: count,
  editors_count: count,
  spend: num,
  impressions: num,
  purchases: num,
  purchase_value: num,
  roas: rate,
  cpa: rate,
  hook_rate_pct: rate,
  hold_rate_pct: rate,
  outbound_ctr_pct: rate,
  lp_atc_rate_pct: rate,
  outbound_cpc: rate,
  cpm: rate,
});

export const scoreboardSchema = z.strictObject({
  ...ownerHeader,
  team_totals: teamTotalsSchema,
  editors: z.array(editorRollupSchema),
});
export type Scoreboard = z.infer<typeof scoreboardSchema>;

const retentionPoint = z.strictObject({ of_impressions_pct: rate, of_3s_views_pct: rate });

const unitSchema = z.strictObject({
  creative_unit_key: z.string(),
  video_id: z.string().nullable(),
  thumbnail_url: z.string().nullable(),
  ad_name: z.string().nullable(),
  video_length_sec: z.number().nullable(),
  short_video_flag: z.boolean(),
  roles: z.array(role),
  products: z.array(z.strictObject({ product_id: z.number().int().positive(), name: z.string() })).nullable(),
  ads: z.array(
    z.strictObject({
      ad_id: z.number().int().positive(),
      meta_ad_id: z.string(),
      name: z.string().nullable(),
      effective_status: z.string().nullable(),
      campaign_id: z.number().int().positive(),
      campaign_name: z.string().nullable(),
      ad_set_id: z.number().int().positive(),
      ad_set_name: z.string().nullable(),
    }),
  ),
  spend: num,
  impressions: num,
  purchases: num,
  purchase_value: num,
  roas: rate,
  target_achievement_pct: rate,
  cpa: rate,
  hook_rate_pct: rate,
  hold_rate_pct: rate,
  outbound_ctr_pct: rate,
  lp_atc_rate_pct: rate,
  outbound_cpc: rate,
  cpm: rate,
  retention: z.strictObject({ p25: retentionPoint, p50: retentionPoint, p75: retentionPoint, p95: retentionPoint, p100: retentionPoint }),
  avg_watch_time_sec: rate,
  quality_ranking: z.string().nullable(),
  engagement_rate_ranking: z.string().nullable(),
  conversion_rate_ranking: z.string().nullable(),
  is_qualified: z.boolean(),
  is_winner: z.boolean(),
  last_date: isoDate.nullable(),
  attribution_settling: z.boolean().nullable(),
  diagnostic_tag: diagnosticTag,
});

export const editorDetailSchema = z.strictObject({
  ...ownerHeader,
  editor: editorRollupSchema,
  units: z.array(unitSchema),
});
export type EditorDetail = z.infer<typeof editorDetailSchema>;

/**
 * The editor's own view: scores, rates and feedback only. Never spend,
 * purchases, purchase value, ROAS, CPA, CPC, CPM, winning spend or target
 * achievement (vayu.md "Editor Privacy Gate"), and nothing derived from a
 * financial comparison beyond the approved Win Rate and scores: no tier, no
 * qualified or winning unit counts, no spend or tier low-data flag, and a
 * craft-only per-video tag.
 */
export const myPerformanceSchema = z.strictObject({
  editor_id: z.number().int().positive(),
  display_name: z.string(),
  ...cardFields,
  ...periodFields,
  hook_rate_pct: rate,
  hold_rate_pct: rate,
  win_rate_pct: rate,
  total_units: count,
  approved_videos: count,
  creative_score: rate,
  operations_score: rate,
  volume_score: rate,
  overall_score: rate,
  low_data: z.strictObject({ hook: z.boolean(), hold: z.boolean() }),
  operations: operationsSchema,
  videos: z.array(
    z.strictObject({
      creative_unit_key: z.string(),
      thumbnail_url: z.string().nullable(),
      ad_name: z.string().nullable(),
      roles: z.array(role),
      hook_rate_pct: rate,
      hold_rate_pct: rate,
      short_video_flag: z.boolean(),
      attribution_settling: z.boolean().nullable(),
      diagnostic_tag: craftTag,
    }),
  ),
});
export type MyPerformance = z.infer<typeof myPerformanceSchema>;

/**
 * get_workspace_leaderboard (migration 20261220153950): the editor-first
 * board every active member can read (docs/evaluation-rules.md §6.5).
 * Scores, rates, counts and craft flags only: never spend, purchases,
 * purchase value, ROAS, CPA, currency, tier, quadrant or notes. Strict
 * objects, so an unexpected key fails the parse and the route answers 500.
 */
const leaderboardEditorSchema = z.strictObject({
  /** Competition rank (1, 1, 3) by Overall, then Creative, then approvals; NULL without an Overall. */
  rank: z.number().int().positive().nullable(),
  editor_id: z.number().int().positive(),
  display_name: z.string(),
  ...cardFields,
  /** True on the signed-in user's own editor row. */
  is_viewer: z.boolean(),
  overall_score: rate,
  creative_score: rate,
  operations_score: rate,
  volume_score: rate,
  submitted_videos: count,
  approved_videos: count,
  /** NULL when the editor's ads don't share one known currency. */
  winning_creatives: count.nullable(),
  qualified_creatives: count.nullable(),
  win_rate_pct: rate,
  low_data: z.strictObject({ hook: z.boolean(), hold: z.boolean(), qualified: z.boolean() }),
});

const leaderboardCreativeSchema = z.strictObject({
  /** 1..10: qualified units first, then by creative_score. */
  rank: z.number().int().positive(),
  unit_key: z.string(),
  title: z.string().nullable(),
  ad_set_name: z.string().nullish(),
  campaign_name: z.string().nullish(),
  thumbnail_url: z.string().nullable(),
  editor_id: z.number().int().positive(),
  editor_name: z.string(),
  editor_avatar_url: storedAvatar,
  role: role,
  /**
   * 40 % ROAS achievement, 25 % Hook, 20 % Hold, 15 % CTR, each capped at 100.
   * For an editor the ROAS part is left out, so it can't be solved for.
   */
  creative_score: rate,
  hook_rate_pct: rate,
  hold_rate_pct: rate,
  outbound_ctr_pct: rate,
  is_short_video: z.boolean(),
  low_data: z.boolean(),
  is_winner: z.boolean(),
});

export const workspaceLeaderboardSchema = z.strictObject({
  date_from: isoDate,
  date_to: isoDate,
  role: role.nullable(),
  attribution_settling: z.boolean(),
  editors: z.array(leaderboardEditorSchema),
  top_creatives: z.array(leaderboardCreativeSchema).max(10),
});
export type WorkspaceLeaderboard = z.infer<typeof workspaceLeaderboardSchema>;
export type LeaderboardEditor = z.infer<typeof leaderboardEditorSchema>;
export type LeaderboardCreative = z.infer<typeof leaderboardCreativeSchema>;

/**
 * Map an analytics RPC error to an API error (see the RAISEs in the migration).
 * The currency reasons (422) are for Owner/Admin only. The editor RPC never
 * raises them; if one ever reached the editor route it would hint at money
 * activity, so it becomes a plain 500 there.
 */
export function analyticsRpcError({
  error,
  notFoundMessage,
  audience,
}: {
  error: { code?: string; message: string; hint?: string };
  notFoundMessage: string;
  audience: "owner" | "editor";
}): NextResponse {
  switch (error.code) {
    case "42501": // not Owner/Admin, or no active editor profile
      return apiError("forbidden", "You can't view this.", error.hint === "no_editor_profile" ? { reason: "no_editor_profile" } : undefined);
    case "22023":
      if (error.hint === "mixed_currencies" || error.hint === "unknown_currency") return currencyError({ hint: error.hint, audience });
      return apiError("invalid_request", "Invalid period.", { reason: "invalid_period" });
    case "P0002":
      return apiError("not_found", notFoundMessage);
    default:
      return apiError("server_error", "Could not load the analytics.");
  }
}

function currencyError({ hint, audience }: { hint: "mixed_currencies" | "unknown_currency"; audience: "owner" | "editor" }): NextResponse {
  switch (audience) {
    case "editor":
      return apiError("server_error", "Could not load the analytics.");
    case "owner":
      // A valid request the workspace's data can't answer in one currency.
      return hint === "mixed_currencies"
        ? apiError("unprocessable", "This period mixes ad account currencies, so amounts can't be added together.", { reason: hint })
        : apiError("unprocessable", "An ad account in this period has no currency set.", { reason: hint });
    default: {
      const unhandled: never = audience;
      return unhandled;
    }
  }
}
