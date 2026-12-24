import { NextResponse } from "next/server";
import { apiError, readOptionalJson, requireWorkspaceManager, type ManagerContext } from "@/lib/api/http";
import { createCheckoutNonce } from "@/lib/billing/checkout-nonce";
import { getBillingConfig } from "@/lib/billing/config";
import { createCheckoutPage, type CheckoutCustomer } from "@/lib/billing/dodo";
import { findPayerCustomer } from "@/lib/billing/payer";
import { billingDisabledResponse, billingMisconfiguredResponse, emptyBodySchema } from "@/lib/billing/responses";
import { getBillingState } from "@/lib/billing/state";
import { reportServerError } from "@/lib/monitoring/posthog-server";

type Context = { params: Promise<{ workspaceId: string }> };

/**
 * POST /api/workspaces/[workspaceId]/billing/checkout (Owner only)
 *      Body: none, or {}.
 *      Opens a Dodo Payments checkout for this workspace. Nothing is granted
 *      here or on return: only the signed webhook changes the plan.
 *
 * Responses: 200 { checkout_url }; 404 reason billing_disabled; 409 reason
 * billing_not_required (never billed) or already_subscribed (use the portal);
 * 502 the provider failed; 503 reason billing_misconfigured.
 */
export async function POST(request: Request, { params }: Context) {
  const auth = await requireWorkspaceManager((await params).workspaceId);
  if (auth.kind === "error") return auth.response;
  if (auth.ctx.role !== "owner") return apiError("forbidden", "Only the workspace owner can start a subscription.");
  const body = await readOptionalJson(request, emptyBodySchema);
  if (body.kind === "error") return body.response;

  const config = getBillingConfig();
  if (config.kind === "disabled") return billingDisabledResponse();
  if (config.kind === "misconfigured") return billingMisconfiguredResponse();

  const { supabase, workspaceId, userId } = auth.ctx;
  const state = await getBillingState({ supabase, workspaceId });
  if (state.kind === "not_found") return apiError("not_found", "Workspace not found.");
  if (state.kind !== "manager") return apiError("server_error", "Could not check the workspace's plan.");
  if (!state.billing.billed) {
    return apiError("conflict", "This workspace doesn't need a plan.", { reason: "billing_not_required" });
  }
  if (state.billing.status === "active" || state.billing.status === "past_due") {
    return apiError("conflict", "There is already a plan. Manage it from the billing portal.", { reason: "already_subscribed" });
  }

  const customer = await findCustomer(auth.ctx);
  if (customer === null) return apiError("server_error", "Could not start the checkout.");
  const nonce = await createCheckoutNonce({ workspaceId, userId });
  if (nonce.kind === "error") {
    reportServerError(nonce.error, { code: "billing_checkout_failed" });
    return apiError("server_error", "Could not start the checkout.");
  }
  const page = await createCheckoutPage({ provider: config.provider, customer, workspaceId, nonce: nonce.nonce });
  if (page.kind === "error") {
    reportServerError(page.error, { code: "billing_provider_failed" });
    return apiError("upstream_error", "The payment provider did not answer. Try again in a moment.");
  }
  return NextResponse.json({ checkout_url: page.url }, { headers: { "Cache-Control": "no-store" } });
}

/**
 * The workspace's customer when the caller is who paid before, else a new one
 * with the caller's account email: a customer holds its payer's saved cards.
 */
async function findCustomer({ supabase, workspaceId, userId }: ManagerContext): Promise<CheckoutCustomer | null> {
  const payer = await findPayerCustomer({ workspaceId, userId });
  if (payer.kind === "error") {
    reportServerError(payer.error, { code: "billing_checkout_failed" });
    return null;
  }
  if (payer.kind === "found") return { kind: "existing", customerId: payer.customerId };
  const { data: account, error: accountError } = await supabase.auth.getUser();
  return accountError || !account.user.email ? null : { kind: "new", email: account.user.email };
}
