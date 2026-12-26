import { z } from "zod";
import { MAX_SYNC_DAYS } from "@/lib/meta/sync-plan";
import { currencyCodeSchema } from "@/lib/validation/editor-spend";
import { pgNumeric, thousandths, type FieldIssue } from "./numeric";

/**
 * Editable workspace settings (docs/evaluation-rules.md §7 knobs).
 * Bounds mirror the column types and checks in the core schema migration,
 * so a request that passes here only fails in Postgres on a race.
 */

const positive = (precision: number, scale: number) =>
  pgNumeric({ precision, scale }).refine((v) => v > 0, "must be greater than 0");
const nonNegative = (precision: number, scale: number) =>
  pgNumeric({ precision, scale }).refine((v) => v >= 0, "must be 0 or more");
const weight = pgNumeric({ precision: 4, scale: 3 }).refine((v) => v >= 0 && v <= 1, "must be between 0 and 1");
const score = pgNumeric({ precision: 5, scale: 2 }).refine((v) => v >= 0 && v <= 100, "must be between 0 and 100");
const count = z.number().int().min(0).max(2_147_483_647);

export const FORMULA_FEEDBACK_MAX = 500;
// Tabs and line breaks are fine; other control characters aren't.
const UNWANTED_CONTROL = /[^\P{Cc}\t\n\r]/u;

/** Free text, counted in characters as Postgres does. Blank means no note. */
const formulaFeedback = z
  .string()
  .trim()
  .refine((value) => [...value].length <= FORMULA_FEEDBACK_MAX, `Write at most ${FORMULA_FEEDBACK_MAX} characters.`)
  .refine((value) => !UNWANTED_CONTROL.test(value), "The note contains characters that can't be saved.")
  .transform((value) => (value === "" ? null : value));

export const CREATIVE_WEIGHTS = [
  "w_creative_roas",
  "w_creative_win_rate",
  "w_creative_hook_rate",
  "w_creative_hold_rate",
  "w_creative_outbound_ctr",
] as const;
export const OPS_WEIGHTS = ["w_ops_creation_time", "w_ops_revisions", "w_ops_revision_time", "w_ops_response_time"] as const;
/** The Overall Score weights (§4.1), default 0.600 / 0.250 / 0.150. */
export const OVERALL_WEIGHTS = ["creative_weight", "operations_weight", "volume_weight"] as const;

export const settingsFieldsSchema = z.strictObject({
  purchase_action_type: z.enum(["omni_purchase", "offsite_conversion.fb_pixel_purchase"]),
  attribution_setting: z.string().trim().min(1).max(64),
  attribution_settling_days: z.number().int().min(0).max(28),
  /** Calendar days, today included, that a Meta sync covers. */
  meta_sync_days: z.number().int().min(1).max(MAX_SYNC_DAYS),

  win_unit_mode: z.enum(["unique_video_id", "ad_id"]),
  win_rule: z.enum(["roas", "cpa", "min_purchases"]),
  target_cpa: positive(18, 4).nullable(),
  min_purchases_for_win: z.number().int().min(1).max(2_147_483_647).nullable(),

  min_spend_qualified: nonNegative(18, 4),
  min_impressions_hook: count,
  min_3s_views_hold: count,
  min_qualified_videos_for_tier: count,

  breakeven_roas: positive(10, 4),
  target_roas: positive(10, 4),
  target_hook_rate_pct: positive(6, 3),
  target_hold_rate_pct: positive(6, 3),
  target_outbound_ctr_pct: positive(6, 3),
  target_win_rate_pct: positive(6, 3),

  target_avg_revisions: positive(6, 3),
  target_response_hours: positive(8, 3),
  target_creation_hours: positive(8, 3),
  target_revision_hours: positive(8, 3),

  w_creative_roas: weight,
  w_creative_win_rate: weight,
  w_creative_hook_rate: weight,
  w_creative_hold_rate: weight,
  w_creative_outbound_ctr: weight,

  w_ops_creation_time: weight,
  w_ops_revisions: weight,
  w_ops_revision_time: weight,
  w_ops_response_time: weight,

  creative_weight: weight,
  operations_weight: weight,
  volume_weight: weight,
  /** Approved videos expected per 7 days; NULL turns the Output Volume score off. */
  target_weekly_approved_videos: positive(6, 2).nullable(),
  matrix_split_score: score,
  tier_excellent_score: score,
  tier_strong_score: score,

  /** Onboarding answers. Owner/Admin only, like the whole row. */
  editor_count_estimate: z.number().int().min(0).max(10_000).nullable(),
  /** Per month, in `editor_spend_currency`. */
  monthly_editor_spend: nonNegative(14, 2).nullable(),
  editor_spend_currency: currencyCodeSchema.nullable(),
  /** The Owner's own Hook/Hold formula, as a note: no calculation reads it. */
  formula_feedback: formulaFeedback.nullable(),
  /** NULL while onboarding is open. */
  onboarding_completed_at: z.iso.datetime({ offset: true }).nullable(),
});

/** Every editable column, as stored. */
export type EditableSettings = z.infer<typeof settingsFieldsSchema>;

/** PATCH body: any subset of the editable columns; unknown keys are rejected. */
export const settingsPatchSchema = settingsFieldsSchema
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, "Send at least one setting to change.");

export type SettingsPatch = z.infer<typeof settingsPatchSchema>;

/** The stored row's editable columns (extra columns such as updated_at are dropped). */
export const storedSettingsSchema = z.object(settingsFieldsSchema.shape);

export const SETTINGS_COLUMNS =
  "workspace_id, purchase_action_type, attribution_setting, attribution_settling_days, meta_sync_days, win_unit_mode, win_rule, target_cpa, min_purchases_for_win, min_spend_qualified, min_impressions_hook, min_3s_views_hold, min_qualified_videos_for_tier, breakeven_roas, target_roas, target_hook_rate_pct, target_hold_rate_pct, target_outbound_ctr_pct, target_win_rate_pct, target_avg_revisions, target_response_hours, target_creation_hours, target_revision_hours, w_creative_roas, w_creative_win_rate, w_creative_hook_rate, w_creative_hold_rate, w_creative_outbound_ctr, w_ops_creation_time, w_ops_revisions, w_ops_revision_time, w_ops_response_time, creative_weight, operations_weight, volume_weight, target_weekly_approved_videos, matrix_split_score, tier_excellent_score, tier_strong_score, editor_count_estimate, monthly_editor_spend, editor_spend_currency, formula_feedback, onboarding_completed_at, updated_at, updated_by";

function sumIssue(row: EditableSettings, keys: readonly (keyof EditableSettings)[], label: string): FieldIssue[] {
  const total = keys.reduce((sum, key) => {
    const value = row[key];
    return sum + (typeof value === "number" ? thousandths(value) : 0);
  }, 0);
  return total === 1000
    ? []
    : [{ path: keys.join("+"), message: `${label} must add up to 1 (they add up to ${(total / 1000).toFixed(3)}).` }];
}

/**
 * Cross-field rules on the full row after a patch is applied: the same
 * table checks Postgres enforces, as readable 422 issues.
 */
export function validateSettings(row: EditableSettings): FieldIssue[] {
  const issues: FieldIssue[] = [
    ...sumIssue(row, CREATIVE_WEIGHTS, "Creative Score weights"),
    ...sumIssue(row, OPS_WEIGHTS, "Operations Score weights"),
    ...sumIssue(row, OVERALL_WEIGHTS, "creative_weight, operations_weight and volume_weight"),
  ];
  if (row.tier_excellent_score < row.tier_strong_score) {
    issues.push({ path: "tier_excellent_score", message: "The Excellent tier score must be at least the Strong tier score." });
  }
  if (row.target_roas < row.breakeven_roas) {
    issues.push({ path: "target_roas", message: "target_roas must be at least breakeven_roas." });
  }
  if (row.win_rule === "cpa" && row.target_cpa === null) {
    issues.push({ path: "target_cpa", message: 'Set target_cpa when win_rule is "cpa".' });
  }
  if (row.win_rule === "min_purchases" && row.min_purchases_for_win === null) {
    issues.push({ path: "min_purchases_for_win", message: 'Set min_purchases_for_win when win_rule is "min_purchases".' });
  }
  if (row.monthly_editor_spend !== null && row.editor_spend_currency === null) {
    issues.push({ path: "editor_spend_currency", message: "Choose the currency of the monthly editor spend." });
  }
  return issues;
}
