import { NextResponse } from "next/server";
import { apiError, readOptionalJson, requireWorkspaceManager } from "@/lib/api/http";
import { getBillingConfig } from "@/lib/billing/config";
import { createPortalPage } from "@/lib/billing/dodo";
import { findPayerCustomer } from "@/lib/billing/payer";
import { billingDisabledResponse, billingMisconfiguredResponse, emptyBodySchema } from "@/lib/billing/responses";
import { getBillingState } from "@/lib/billing/state";
import { reportServerError } from "@/lib/monitoring/posthog-server";

type Context = { params: Promise<{ workspaceId: string }> };

/**
 * POST /api/workspaces/[workspaceId]/billing/portal (the Owner who paid only)
 *      Body: none, or {}.
 *      Opens the Dodo Payments customer portal (card, invoices, cancelling)
 *      for this workspace's own plan. The link signs its holder in: it is
 *      never stored or logged. It shows the payer's cards and invoices, so
 *      an Admin gets 403 and another Owner 409.
 *
 * Responses: 200 { portal_url }; 404 reason billing_disabled; 409 reason
 * no_billing_account (`has_portal` is false: never paid here, somebody else
 * pays, or another workspace's plan covers this one); 502 the provider failed;
 * 503 reason billing_misconfigured.
 */
export async function POST(request: Request, { params }: Context) {
  const auth = await requireWorkspaceManager((await params).workspaceId);
  if (auth.kind === "error") return auth.response;
  if (auth.ctx.role !== "owner") return apiError("forbidden", "Only the workspace owner can manage the subscription.");
  const body = await readOptionalJson(request, emptyBodySchema);
  if (body.kind === "error") return body.response;

  const config = getBillingConfig();
  if (config.kind === "disabled") return billingDisabledResponse();
  if (config.kind === "misconfigured") return billingMisconfiguredResponse();

  const { supabase, workspaceId, userId } = auth.ctx;
  const state = await getBillingState({ supabase, workspaceId });
  if (state.kind === "not_found") return apiError("not_found", "Workspace not found.");
  if (state.kind !== "manager") return apiError("server_error", "Could not open the billing portal.");
  if (!state.billing.has_portal) return noBillingAccount();

  // Checks the payer again on the row itself: it may have changed since.
  const customer = await findPayerCustomer({ workspaceId, userId });
  if (customer.kind === "error") {
    reportServerError(customer.error, { code: "server_database_error" });
    return apiError("server_error", "Could not open the billing portal.");
  }
  if (customer.kind === "none") return noBillingAccount();

  const page = await createPortalPage({ provider: config.provider, customerId: customer.customerId });
  if (page.kind === "error") {
    reportServerError(page.error, { code: "billing_provider_failed" });
    return apiError("upstream_error", "The payment provider did not answer. Try again in a moment.");
  }
  return NextResponse.json({ portal_url: page.url }, { headers: { "Cache-Control": "no-store" } });
}

function noBillingAccount() {
  return apiError("conflict", "You have no subscription to manage in this workspace.", { reason: "no_billing_account" });
}
