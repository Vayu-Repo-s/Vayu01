import { after, NextResponse } from "next/server";
import { retryPendingCleanup } from "@/lib/account/cleanup";
import { apiError, readBodyWithLimit } from "@/lib/api/http";
import { getWebhookConfig } from "@/lib/billing/config";
import { billingDisabledResponse, billingMisconfiguredResponse } from "@/lib/billing/responses";
import { applyOutcomeSchema, MAX_WEBHOOK_BYTES, readWebhook, type ApplyOutcome, type SubscriptionEvent } from "@/lib/billing/webhook";
import { reportServerError } from "@/lib/monitoring/posthog-server";
import { createAdminClient } from "@/lib/supabase/admin";

const ROUTE = "/api/billing/webhooks/dodo";

/**
 * POST /api/billing/webhooks/dodo (Dodo Payments; no session)
 *      The only way a plan changes. Authenticated by the Standard Webhooks
 *      signature over the raw body, so it skips the origin check
 *      (ORIGIN_EXEMPT_PATHS): nothing is read or written before it passes.
 *
 * Dodo retries anything but a 2xx, so 5xx is only for what a retry can fix.
 * Responses: 200 { received: true }; 400 verified but unreadable; 401 bad or
 * missing signature; 404 reason billing_disabled; 413 too large; 500 not
 * saved; 503 reason billing_misconfigured.
 */
export async function POST(request: Request) {
  const config = getWebhookConfig();
  if (config.kind === "disabled") return billingDisabledResponse();
  if (config.kind === "misconfigured") return billingMisconfiguredResponse();

  const body = await readBodyWithLimit(request, MAX_WEBHOOK_BYTES);
  if (body.kind === "too_large") return apiError("payload_too_large", "The body is too large.");
  if (body.kind === "unreadable") return apiError("invalid_request", "Could not read the body.");

  const read = readWebhook({ body: new TextDecoder().decode(body.bytes), headers: request.headers, secret: config.secret });
  switch (read.kind) {
    case "bad_signature":
      return apiError("unauthorized", "Invalid webhook signature.");
    case "invalid":
      reportServerError(new Error("Unreadable billing webhook."), { code: "billing_webhook_failed" });
      return apiError("invalid_request", "Unexpected webhook payload.");
    case "other":
      return NextResponse.json({ received: true });
    case "subscription":
      return applyEvent({ event: read.event, productId: config.productId });
    default: {
      const unreachable: never = read;
      return unreachable;
    }
  }
}

async function applyEvent({ event, productId }: { event: SubscriptionEvent; productId: string }): Promise<NextResponse> {
  const saved = await saveEvent({ event, productId });
  if (saved.kind === "error") {
    reportServerError(saved.error, { code: "billing_webhook_failed" });
    return apiError("server_error", "Could not save the event.");
  }
  const { outcome } = saved;
  switch (outcome) {
    case "applied":
    case "duplicate":
    case "stale":
    case "ignored":
      break;
    // Someone may be paying without getting access. A retry won't help; an operator must look.
    case "unknown_workspace":
    case "wrong_product":
    case "invalid_nonce":
    case "duplicate_subscription":
      reportServerError(new Error("A subscription matches no workspace."), { code: "billing_subscription_unmatched" });
      break;
    // Paid after the workspace or account was deleted. The database queued the
    // cancellation; an operator may want to refund the payment.
    case "abandoned":
      reportServerError(new Error("A deleted workspace's checkout was paid."), { code: "billing_subscription_unmatched" });
      after(() => retryPendingCleanup({ db: createAdminClient(), route: ROUTE }));
      break;
    default: {
      const unreachable: never = outcome;
      return unreachable;
    }
  }
  return NextResponse.json({ received: true });
}

type SaveResult = { kind: "ok"; outcome: ApplyOutcome } | { kind: "error"; error: unknown };

async function saveEvent({ event, productId }: { event: SubscriptionEvent; productId: string }): Promise<SaveResult> {
  try {
    const { data, error } = await createAdminClient().rpc("apply_billing_event", {
      p_event_id: event.id,
      p_event_type: event.type,
      p_event_at: event.at,
      p_expected_product_id: productId,
      p_subscription_id: event.subscriptionId,
      p_customer_id: event.customerId,
      p_product_id: event.productId,
      p_status: event.status,
      p_cancel_at_period_end: event.cancelAtPeriodEnd,
      ...(event.workspaceId === null ? {} : { p_workspace_id: event.workspaceId }),
      ...(event.checkoutNonce === null ? {} : { p_checkout_nonce: event.checkoutNonce }),
      ...(event.nextBillingAt === null ? {} : { p_next_billing_at: event.nextBillingAt }),
      ...(event.pastDueEndsAt === null ? {} : { p_past_due_ends_at: event.pastDueEndsAt }),
    });
    if (error) return { kind: "error", error };
    return { kind: "ok", outcome: applyOutcomeSchema.parse(data) };
  } catch (error) {
    return { kind: "error", error };
  }
}
