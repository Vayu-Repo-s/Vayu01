import { describe, expect, it } from "vitest";
import { productCreateSchema, productPatchSchema, editorCreateSchema, editorPatchSchema, validateProductTargets } from "./catalog";
import { settingsPatchSchema, storedSettingsSchema, validateSettings, type EditableSettings } from "./settings";

/** The schema defaults (docs/evaluation-rules.md §7). */
const DEFAULT_SETTINGS: EditableSettings = {
  purchase_action_type: "omni_purchase",
  attribution_setting: "unified_adset",
  attribution_settling_days: 7,
  meta_sync_days: 7,
  win_unit_mode: "unique_video_id",
  win_rule: "roas",
  target_cpa: null,
  min_purchases_for_win: null,
  min_spend_qualified: 100,
  min_impressions_hook: 1000,
  min_3s_views_hold: 300,
  min_qualified_videos_for_tier: 5,
  breakeven_roas: 1.5,
  target_roas: 2.5,
  target_hook_rate_pct: 30,
  target_hold_rate_pct: 25,
  target_outbound_ctr_pct: 1,
  target_win_rate_pct: 30,
  target_avg_revisions: 1.5,
  target_response_hours: 2,
  target_creation_hours: 24,
  target_revision_hours: 6,
  w_creative_roas: 0.35,
  w_creative_win_rate: 0.25,
  w_creative_hook_rate: 0.15,
  w_creative_hold_rate: 0.15,
  w_creative_outbound_ctr: 0.1,
  w_ops_creation_time: 0.35,
  w_ops_revisions: 0.3,
  w_ops_revision_time: 0.2,
  w_ops_response_time: 0.15,
  creative_weight: 0.6,
  operations_weight: 0.25,
  volume_weight: 0.15,
  target_weekly_approved_videos: 10,
  matrix_split_score: 70,
  tier_excellent_score: 80,
  tier_strong_score: 65,
  editor_count_estimate: null,
  monthly_editor_spend: null,
  editor_spend_currency: null,
  formula_feedback: null,
  onboarding_completed_at: null,
};

const issuesOf = (patch: Partial<EditableSettings>) => validateSettings({ ...DEFAULT_SETTINGS, ...patch });

describe("onboarding settings", () => {
  const parse = (patch: Record<string, unknown>) => settingsPatchSchema.safeParse(patch);

  it("accepts the answers and clearing them", () => {
    const patch = {
      editor_count_estimate: 4,
      monthly_editor_spend: 2400.5,
      editor_spend_currency: "USD",
      formula_feedback: "Hook = 2s views\nHold = 50%",
      onboarding_completed_at: "2026-12-25T10:00:00.000Z",
    };
    expect(parse(patch)).toEqual({ success: true, data: patch });
    const cleared = {
      editor_count_estimate: null,
      monthly_editor_spend: null,
      editor_spend_currency: null,
      formula_feedback: null,
      onboarding_completed_at: null,
    };
    expect(parse(cleared)).toEqual({ success: true, data: cleared });
    expect(parse({ editor_count_estimate: 0, monthly_editor_spend: 0 }).success).toBe(true);
    expect(parse({ editor_count_estimate: 10_000, monthly_editor_spend: 999_999_999_999.99 }).success).toBe(true);
  });

  it("reads a timestamp the way PostgREST writes it", () => {
    const stored = { ...DEFAULT_SETTINGS, onboarding_completed_at: "2026-12-25T09:41:48.123456+00:00" };
    expect(storedSettingsSchema.safeParse(stored).success).toBe(true);
  });

  it.each([
    { editor_count_estimate: -1 },
    { editor_count_estimate: 10_001 },
    { editor_count_estimate: 2.5 },
    { monthly_editor_spend: -0.01 },
    { monthly_editor_spend: 10.005 },
    { monthly_editor_spend: 1_000_000_000_000 },
    { monthly_editor_spend: "2400" },
    { editor_spend_currency: "usd" },
    { editor_spend_currency: "US" },
    { editor_spend_currency: "USD\n" },
    { editor_spend_currency: "" },
    { formula_feedback: "a\u0000b" },
    { formula_feedback: "a\u0085b" },
    { onboarding_completed_at: "2026-12-25" },
    { onboarding_completed_at: true },
  ])("refuses %j", (patch) => {
    expect(parse(patch).success).toBe(false);
  });

  it("trims the note, reads a blank one as none and counts characters, not UTF-16 units", () => {
    expect(parse({ formula_feedback: "  3s / reach  " }).data).toEqual({ formula_feedback: "3s / reach" });
    expect(parse({ formula_feedback: "   " }).data).toEqual({ formula_feedback: null });
    expect(parse({ formula_feedback: "\u{1F600}".repeat(500) }).success).toBe(true);
    expect(parse({ formula_feedback: "\u{1F600}".repeat(501) }).success).toBe(false);
  });

  it("needs a currency with an amount, but not the other way round", () => {
    expect(issuesOf({ monthly_editor_spend: 100 }).map((i) => i.path)).toEqual(["editor_spend_currency"]);
    expect(issuesOf({ monthly_editor_spend: 0 }).map((i) => i.path)).toEqual(["editor_spend_currency"]);
    expect(issuesOf({ monthly_editor_spend: 100, editor_spend_currency: "INR" })).toEqual([]);
    expect(issuesOf({ editor_spend_currency: "INR" })).toEqual([]);
  });
});

describe("settingsPatchSchema", () => {
  it("accepts a partial patch and rejects empty or unknown keys", () => {
    expect(settingsPatchSchema.safeParse({ target_roas: 3 }).success).toBe(true);
    expect(settingsPatchSchema.safeParse({}).success).toBe(false);
    expect(settingsPatchSchema.safeParse({ updated_by: "x" }).success).toBe(false);
    expect(settingsPatchSchema.safeParse({ workspace_id: 2 }).success).toBe(false);
  });

  it("enforces column bounds and precision", () => {
    const bad = [
      { w_creative_roas: 1.2 },
      { w_creative_roas: -0.1 },
      { w_creative_roas: 0.3333 }, // numeric(4,3)
      { target_roas: 0 },
      { target_hook_rate_pct: 1000 }, // numeric(6,3) < 1000
      { tier_strong_score: 101 },
      { attribution_settling_days: 29 },
      { meta_sync_days: 0 },
      { meta_sync_days: 366 },
      { meta_sync_days: 7.5 },
      { meta_sync_days: "30" },
      { meta_sync_days: null },
      { min_impressions_hook: 1.5 },
      { purchase_action_type: "purchase" },
      { attribution_setting: "  " },
      { target_roas: "3" },
      { target_cpa: Number.POSITIVE_INFINITY },
    ];
    for (const patch of bad) expect(settingsPatchSchema.safeParse(patch).success, JSON.stringify(patch)).toBe(false);
    expect(settingsPatchSchema.safeParse({ target_cpa: null, min_spend_qualified: 0, w_creative_roas: 0.335 }).success).toBe(true);
  });
});

describe("Output Volume settings", () => {
  it("defaults to 60/25/15 and validates the weekly target", () => {
    expect(settingsPatchSchema.safeParse({ volume_weight: 0.15 }).success).toBe(true);
    expect(settingsPatchSchema.safeParse({ volume_weight: 1.2 }).success).toBe(false);
    expect(settingsPatchSchema.safeParse({ volume_weight: -0.1 }).success).toBe(false);
    expect(settingsPatchSchema.safeParse({ target_weekly_approved_videos: 7.5 }).success).toBe(true);
    expect(settingsPatchSchema.safeParse({ target_weekly_approved_videos: null }).success).toBe(true);
    expect(settingsPatchSchema.safeParse({ target_weekly_approved_videos: 0 }).success).toBe(false);
    expect(settingsPatchSchema.safeParse({ target_weekly_approved_videos: 1.005 }).success).toBe(false);
    expect(settingsPatchSchema.safeParse({ target_weekly_approved_videos: 10_000 }).success).toBe(false);
    expect(validateSettings({ ...DEFAULT_SETTINGS, target_weekly_approved_videos: null })).toEqual([]);
  });
});

describe("validateSettings", () => {
  it("passes the defaults and the stored-row parse", () => {
    expect(validateSettings(DEFAULT_SETTINGS)).toEqual([]);
    expect(storedSettingsSchema.safeParse({ ...DEFAULT_SETTINGS, workspace_id: 1, updated_at: "x" }).success).toBe(true);
  });

  it("checks weight sums exactly (no float drift)", () => {
    // 0.1 + 0.2 style sums that are exactly 1 in thousandths must pass.
    expect(issuesOf({ w_creative_roas: 0.3, w_creative_win_rate: 0.3, w_creative_hook_rate: 0.2, w_creative_hold_rate: 0.1, w_creative_outbound_ctr: 0.1 })).toEqual([]);
    expect(issuesOf({ w_creative_roas: 0.4 })).toEqual([
      expect.objectContaining({ message: expect.stringContaining("add up to 1.050") }),
    ]);
    expect(issuesOf({ w_ops_revisions: 0.1 })[0]?.message).toContain("Operations Score weights");
    expect(issuesOf({ creative_weight: 0.7 })).toEqual([
      {
        path: "creative_weight+operations_weight+volume_weight",
        message: "creative_weight, operations_weight and volume_weight must add up to 1 (they add up to 1.100).",
      },
    ]);
    // A workspace that kept the old 70/30 split has volume_weight 0.
    expect(issuesOf({ creative_weight: 0.7, operations_weight: 0.3, volume_weight: 0 })).toEqual([]);
    expect(issuesOf({ creative_weight: 0.333, operations_weight: 0.333, volume_weight: 0.334 })).toEqual([]);
    expect(issuesOf({ volume_weight: 0 })[0]?.message).toContain("add up to 0.850");
  });

  it("checks tier order, ROAS order and win-rule inputs", () => {
    expect(issuesOf({ tier_strong_score: 85 }).map((i) => i.path)).toEqual(["tier_excellent_score"]);
    expect(issuesOf({ target_roas: 1.2 }).map((i) => i.path)).toEqual(["target_roas"]);
    expect(issuesOf({ win_rule: "cpa" }).map((i) => i.path)).toEqual(["target_cpa"]);
    expect(issuesOf({ win_rule: "cpa", target_cpa: 400 })).toEqual([]);
    expect(issuesOf({ win_rule: "min_purchases" }).map((i) => i.path)).toEqual(["min_purchases_for_win"]);
    expect(issuesOf({ target_roas: 1.5, breakeven_roas: 1.5 })).toEqual([]);
  });
});

describe("editor and product schemas", () => {
  it("validates editors", () => {
    expect(editorCreateSchema.safeParse({ display_name: " Manish " }).data).toEqual({ display_name: "Manish" });
    expect(editorCreateSchema.safeParse({ display_name: "" }).success).toBe(false);
    expect(editorCreateSchema.safeParse({ display_name: "x".repeat(121) }).success).toBe(false);
    expect(editorCreateSchema.safeParse({ display_name: "M", user_id: "not-a-uuid" }).success).toBe(false);
    expect(editorCreateSchema.safeParse({ display_name: "M", workspace_id: 2 }).success).toBe(false);
    expect(editorPatchSchema.safeParse({}).success).toBe(false);
    expect(editorPatchSchema.safeParse({ user_id: null }).success).toBe(true);
    expect(editorCreateSchema.safeParse({ display_name: "M", weekly_output_target: 3.5 }).data).toEqual({ display_name: "M", weekly_output_target: 3.5 });
    expect(editorCreateSchema.safeParse({ display_name: "M", weekly_output_target: 0 }).success).toBe(false);
    expect(editorPatchSchema.safeParse({ weekly_output_target: null }).success).toBe(true);
    expect(editorPatchSchema.safeParse({ weekly_output_target: -1 }).success).toBe(false);
  });

  it("validates products and their overrides", () => {
    expect(productCreateSchema.safeParse({ name: "Glow Serum", target_roas: 3, target_cpa: null }).success).toBe(true);
    expect(productCreateSchema.safeParse({ name: "Glow Serum", target_roas: 0 }).success).toBe(false);
    expect(productCreateSchema.safeParse({ name: "Glow Serum", target_hook_rate_pct: 12.3456 }).success).toBe(false);
    expect(productCreateSchema.safeParse({ name: "Glow Serum", is_active: false }).success).toBe(false);
    expect(productPatchSchema.safeParse({ is_active: true }).success).toBe(true);
    expect(productPatchSchema.safeParse({}).success).toBe(false);
  });

  it("keeps a product's effective target ROAS at or above its effective breakeven", () => {
    const workspace = { breakeven_roas: 1.5, target_roas: 2.5 };
    const check = (breakeven_roas: number | null, target_roas: number | null) =>
      validateProductTargets({ product: { breakeven_roas, target_roas }, workspace });
    // Both overrides.
    expect(check(2, 1.5)).toEqual([{ path: "target_roas", message: "target_roas must be at least breakeven_roas." }]);
    expect(check(2, 2)).toEqual([]);
    expect(check(3, 4)).toEqual([]);
    // Only breakeven set: compared with the workspace target (2.5).
    expect(check(2, null)).toEqual([]);
    expect(check(3, null)).toEqual([expect.objectContaining({ path: "breakeven_roas" })]);
    // Only target set: compared with the workspace breakeven (1.5).
    expect(check(null, 1.5)).toEqual([]);
    expect(check(null, 1.2)).toEqual([expect.objectContaining({ path: "target_roas" })]);
    // Neither: the workspace pair, which Postgres already keeps in order.
    expect(check(null, null)).toEqual([]);
  });
});
