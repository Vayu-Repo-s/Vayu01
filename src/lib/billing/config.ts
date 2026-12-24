import "server-only";
import { z } from "zod";
import { getAppOrigin } from "@/lib/auth/redirects";

/**
 * Billing is off unless BILLING_ENABLED=true: a self-hosted copy has no
 * paywall and needs none of the DODO_PAYMENTS_* variables.
 */
export function isBillingEnabled(): boolean {
  return process.env.BILLING_ENABLED?.trim() === "true";
}

const providerSchema = z.object({
  apiKey: z.string().trim().min(1),
  productId: z.string().trim().min(1),
  // The SDK defaults to live mode. Ours is test mode, so a forgotten variable never takes real money.
  environment: z.enum(["test_mode", "live_mode"]),
  appOrigin: z.string(),
});

export type ProviderConfig = z.infer<typeof providerSchema>;

export type BillingConfig = { kind: "disabled" } | { kind: "misconfigured" } | { kind: "enabled"; provider: ProviderConfig };

/** What checkout and the portal need. `misconfigured` means a variable is missing or invalid. */
export function getBillingConfig(): BillingConfig {
  if (!isBillingEnabled()) return { kind: "disabled" };
  const parsed = providerSchema.safeParse({
    apiKey: process.env.DODO_PAYMENTS_API_KEY,
    productId: process.env.DODO_PAYMENTS_PRODUCT_ID,
    environment: process.env.DODO_PAYMENTS_ENVIRONMENT?.trim() || "test_mode",
    appOrigin: getAppOrigin(),
  });
  return parsed.success ? { kind: "enabled", provider: parsed.data } : { kind: "misconfigured" };
}

export type WebhookConfig = { kind: "disabled" } | { kind: "misconfigured" } | { kind: "enabled"; secret: string; productId: string };

/** The webhook needs no API key: it only checks signatures. */
export function getWebhookConfig(): WebhookConfig {
  if (!isBillingEnabled()) return { kind: "disabled" };
  const secret = process.env.DODO_PAYMENTS_WEBHOOK_SECRET?.trim();
  const productId = process.env.DODO_PAYMENTS_PRODUCT_ID?.trim();
  return secret && productId ? { kind: "enabled", secret, productId } : { kind: "misconfigured" };
}
