import { io } from "next/cache";
import { redirect } from "next/navigation";
import { isBillingEnabled } from "@/lib/billing/config";
import { getClaimedPromoOffer } from "@/lib/promo/promo";
import { createClient } from "@/lib/supabase/server";
import { listMyMemberships } from "@/lib/workspaces/membership";
import { DEFAULT_ONBOARDING_TARGETS, type OnboardingDraft } from "./onboarding.types";
import { OnboardingWizard } from "./wizard";

/**
 * Users with 0 workspaces start at Step 1; Owner/Admin users whose workspace
 * still has `onboarding_completed_at IS NULL` resume at Step 2; everyone else
 * goes straight home.
 */
export async function OnboardingGate() {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const userId = data?.claims.sub;
  if (typeof userId !== "string") redirect("/login?next=/onboarding");

  const email = typeof data?.claims.email === "string" ? data.claims.email : undefined;
  const memberships = await listMyMemberships(supabase, userId);

  await io();
  if (memberships.length > 0) {
    const managerWorkspaceIds = memberships
      .filter((membership) => membership.role === "owner" || membership.role === "admin")
      .map((membership) => membership.workspace_id);
    if (managerWorkspaceIds.length === 0) redirect("/");

    const { data: openRows, error } = await supabase
      .from("workspace_settings")
      .select(
        "workspace_id, editor_count_estimate, monthly_editor_spend, editor_spend_currency, target_roas, breakeven_roas, target_hook_rate_pct, target_hold_rate_pct, formula_feedback, meta_sync_days",
      )
      .in("workspace_id", managerWorkspaceIds)
      .is("onboarding_completed_at", null)
      .order("workspace_id", { ascending: true })
      .limit(1);

    const openRow = !error ? openRows?.[0] : undefined;
    if (!openRow) redirect("/");

    const initialDraft: OnboardingDraft = {
      editor_count_estimate: openRow.editor_count_estimate,
      monthly_editor_spend: openRow.monthly_editor_spend,
      editor_spend_currency: openRow.editor_spend_currency ?? "USD",
      target_roas: openRow.target_roas ?? DEFAULT_ONBOARDING_TARGETS.target_roas,
      breakeven_roas: openRow.breakeven_roas ?? DEFAULT_ONBOARDING_TARGETS.breakeven_roas,
      target_hook_rate_pct: openRow.target_hook_rate_pct ?? DEFAULT_ONBOARDING_TARGETS.target_hook_rate_pct,
      target_hold_rate_pct: openRow.target_hold_rate_pct ?? DEFAULT_ONBOARDING_TARGETS.target_hold_rate_pct,
      meta_sync_days: openRow.meta_sync_days ?? 7,
      formula_feedback: openRow.formula_feedback,
    };

    return (
      <OnboardingWizard
        initialStep={2}
        initialWorkspaceId={openRow.workspace_id}
        initialDraft={initialDraft}
        isOwner={memberships.some((m) => m.workspace_id === openRow.workspace_id && m.role === "owner")}
        billingEnabled={isBillingEnabled()}
        email={email}
      />
    );
  }

  // BILLING_ENABLED is read on each request, not at build time.
  const billingEnabled = isBillingEnabled();
  const initialPromoOffer = billingEnabled ? await getClaimedPromoOffer() : { kind: "none" as const };
  return (
    <OnboardingWizard
      initialStep={1}
      billingEnabled={billingEnabled}
      initialPromoOffer={initialPromoOffer}
      email={email}
    />
  );
}
