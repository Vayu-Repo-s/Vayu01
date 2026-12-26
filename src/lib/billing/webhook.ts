import "server-only";
import DodoPayments from "dodopayments";
import { z } from "zod";

/**
 * Reading a Dodo Payments webhook. The signature (Standard Webhooks: HMAC over
 * id, timestamp and the raw body, with a 5-minute window) is checked first;
 * the SDK then only parses JSON, so the payload is validated here.
 */

/** Dodo's subscription payloads are a few KB. */
export const MAX_WEBHOOK_BYTES = 256 * 1024;

const timestampSchema = z.iso.datetime({ offset: true });
const idSchema = z.string().min(1).max(255);

const subscriptionEventSchema = z.object({
  timestamp: timestampSchema,
  data: z.object({
    subscription_id: idSchema,
    product_id: idSchema,
    status: idSchema,
    customer: z.object({ customer_id: idSchema }),
    metadata: z.record(z.string(), z.unknown()).nullish(),
    next_billing_date: timestampSchema.nullish(),
    past_due_ends_at: timestampSchema.nullish(),
    cancel_at_next_billing_date: z.boolean().nullish(),
  }),
});

/**
 * Checkout sends it as a string of digits. Static payment links let anyone
 * choose it, so the database takes it only with that workspace's nonce.
 */
const workspaceIdSchema = z
  .string()
  .regex(/^[1-9]\d{0,15}$/)
  .transform(Number)
  .refine(Number.isSafeInteger);

/** What create_billing_checkout_nonce makes: 32 random bytes in base64url. */
export const checkoutNonceSchema = z.string().regex(/^[\w-]{43}$/);

export type SubscriptionEvent = {
  id: string;
  type: string;
  at: string;
  subscriptionId: string;
  customerId: string;
  productId: string;
  status: string;
  workspaceId: number | null;
  checkoutNonce: string | null;
  nextBillingAt: string | null;
  pastDueEndsAt: string | null;
  cancelAtPeriodEnd: boolean;
};

export type WebhookRead =
  | { kind: "subscription"; event: SubscriptionEvent }
  /** Verified, but about something the app doesn't act on (payments, refunds, …). */
  | { kind: "other" }
  | { kind: "bad_signature" }
  | { kind: "invalid" };

export function readWebhook({ body, headers, secret }: { body: string; headers: Headers; secret: string }): WebhookRead {
  const id = headers.get("webhook-id");
  const signature = headers.get("webhook-signature");
  const timestamp = headers.get("webhook-timestamp");
  if (!id || !signature || !timestamp) return { kind: "bad_signature" };

  let payload: unknown;
  try {
    // The client makes no request here, so it needs no real API key.
    payload = new DodoPayments({ bearerToken: "unused", environment: "test_mode", logLevel: "off" }).webhooks.unwrap(body, {
      headers: { "webhook-id": id, "webhook-signature": signature, "webhook-timestamp": timestamp },
      key: secret,
    });
  } catch {
    return { kind: "bad_signature" };
  }

  const type = z.object({ type: idSchema }).safeParse(payload);
  if (!type.success) return { kind: "invalid" };
  if (!type.data.type.startsWith("subscription.")) return { kind: "other" };
  const parsed = subscriptionEventSchema.safeParse(payload);
  if (!parsed.success) return { kind: "invalid" };

  const { timestamp: at, data } = parsed.data;
  const workspaceId = workspaceIdSchema.safeParse(data.metadata?.workspace_id);
  const checkoutNonce = checkoutNonceSchema.safeParse(data.metadata?.checkout_nonce);
  return {
    kind: "subscription",
    event: {
      id,
      type: type.data.type,
      at,
      subscriptionId: data.subscription_id,
      customerId: data.customer.customer_id,
      productId: data.product_id,
      status: data.status,
      workspaceId: workspaceId.success ? workspaceId.data : null,
      checkoutNonce: checkoutNonce.success ? checkoutNonce.data : null,
      nextBillingAt: data.next_billing_date ?? null,
      pastDueEndsAt: data.past_due_ends_at ?? null,
      cancelAtPeriodEnd: data.cancel_at_next_billing_date ?? false,
    },
  };
}

/** What apply_billing_event did. The last five may be money without access. */
export const applyOutcomeSchema = z.enum([
  "applied",
  "duplicate",
  "stale",
  "ignored",
  "unknown_workspace",
  "wrong_product",
  "invalid_nonce",
  "duplicate_subscription",
  "abandoned",
]);
export type ApplyOutcome = z.infer<typeof applyOutcomeSchema>;
