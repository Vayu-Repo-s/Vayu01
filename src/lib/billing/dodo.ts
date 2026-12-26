import "server-only";
import DodoPayments from "dodopayments";
import { z } from "zod";
import type { ProviderConfig } from "./config";

/**
 * The Dodo Payments calls the app makes: two return a page the browser is sent
 * to, one ends a subscription. The provider's error text is never returned: it
 * may name a customer.
 */

const TIMEOUT_MS = 10_000;

const pageUrlSchema = z.url({ protocol: /^https$/ });

export type HostedPage = { kind: "ok"; url: string } | { kind: "error"; error: unknown };

function dodoClient(provider: ProviderConfig): DodoPayments {
  return new DodoPayments({
    bearerToken: provider.apiKey,
    environment: provider.environment,
    timeout: TIMEOUT_MS,
    maxRetries: 1,
    logLevel: "off",
  });
}

async function hostedPage(load: () => Promise<unknown>): Promise<HostedPage> {
  try {
    return { kind: "ok", url: pageUrlSchema.parse(await load()) };
  } catch (error) {
    return { kind: "error", error };
  }
}

export type CheckoutCustomer = { kind: "existing"; customerId: string } | { kind: "new"; email: string };

/**
 * The webhook finds the workspace of a new subscription by `metadata.workspace_id`,
 * and believes it only because `checkout_nonce` belongs to that workspace.
 */
export async function createCheckoutPage({
  provider,
  customer,
  workspaceId,
  nonce,
}: {
  provider: ProviderConfig;
  customer: CheckoutCustomer;
  workspaceId: number;
  nonce: string;
}): Promise<HostedPage> {
  return hostedPage(async () => {
    const session = await dodoClient(provider).checkoutSessions.create({
      product_cart: [{ product_id: provider.productId, quantity: 1 }],
      customer: customer.kind === "existing" ? { customer_id: customer.customerId } : { email: customer.email },
      metadata: { workspace_id: String(workspaceId), checkout_nonce: nonce },
      return_url: `${provider.appOrigin}/settings?billing=returned`,
    });
    return session.checkout_url;
  });
}

export async function createPortalPage({
  provider,
  customerId,
}: {
  provider: ProviderConfig;
  customerId: string;
}): Promise<HostedPage> {
  return hostedPage(async () => {
    const session = await dodoClient(provider).customers.customerPortal.create(customerId, {
      return_url: `${provider.appOrigin}/settings`,
    });
    return session.link;
  });
}

/**
 * End the subscription of a deleted workspace. A paid one runs to the end of
 * its period and never renews; one with nothing paid left ends now. Safe to
 * repeat. Throws when Dodo didn't confirm, also for a subscription it doesn't
 * know: with the wrong key or mode the real one would keep charging.
 */
export async function endSubscription({
  provider,
  subscriptionId,
}: {
  provider: ProviderConfig;
  subscriptionId: string;
}): Promise<void> {
  const { subscriptions } = dodoClient(provider);
  const current = await subscriptions.retrieve(subscriptionId);
  switch (current.status) {
    case "cancelled":
    case "failed":
    case "expired":
      return;
    case "active": {
      if (current.cancel_at_next_billing_date) return;
      const updated = await subscriptions.update(subscriptionId, {
        cancel_at_next_billing_date: true,
        cancel_reason: "cancelled_by_customer",
      });
      if (!updated.cancel_at_next_billing_date) throw new Error("Dodo did not schedule the cancellation.");
      return;
    }
    case "pending":
    case "on_hold":
    case "paused":
    case "past_due": {
      const updated = await subscriptions.update(subscriptionId, { status: "cancelled", cancel_reason: "cancelled_by_customer" });
      if (updated.status !== "cancelled") throw new Error("Dodo did not cancel the subscription.");
      return;
    }
    default: {
      const unknown: never = current.status;
      throw new Error("Dodo returned an unknown subscription status.", { cause: unknown });
    }
  }
}
