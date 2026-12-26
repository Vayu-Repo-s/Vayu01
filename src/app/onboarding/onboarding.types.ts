import type { PromoUnavailableReason } from "@/lib/promo/code";

export const EDITOR_SPEND_CURRENCIES = ["USD", "INR", "EUR", "GBP", "AUD", "CAD"] as const;

export type OnboardingPromoOffer =
  | { kind: "none" }
  | { kind: "available"; freeDays: number }
  | { kind: "unavailable"; reason: PromoUnavailableReason }
  | { kind: "throttled" }
  | { kind: "error" };

export const DEFAULT_ONBOARDING_TARGETS = {
  target_roas: 2.5,
  breakeven_roas: 1.5,
  target_hook_rate_pct: 30,
  target_hold_rate_pct: 25,
} as const;

export type OnboardingStep = 1 | 2 | 3 | 4;

export type OnboardingDraft = {
  editor_count_estimate: number | null;
  monthly_editor_spend: number | null;
  editor_spend_currency: string | null;
  target_roas: number;
  breakeven_roas: number;
  target_hook_rate_pct: number;
  target_hold_rate_pct: number;
  meta_sync_days: number;
  formula_feedback: string | null;
};

export const EMPTY_ONBOARDING_DRAFT: OnboardingDraft = {
  editor_count_estimate: null,
  monthly_editor_spend: null,
  editor_spend_currency: "USD",
  target_roas: DEFAULT_ONBOARDING_TARGETS.target_roas,
  breakeven_roas: DEFAULT_ONBOARDING_TARGETS.breakeven_roas,
  target_hook_rate_pct: DEFAULT_ONBOARDING_TARGETS.target_hook_rate_pct,
  target_hold_rate_pct: DEFAULT_ONBOARDING_TARGETS.target_hold_rate_pct,
  meta_sync_days: 7,
  formula_feedback: null,
};
