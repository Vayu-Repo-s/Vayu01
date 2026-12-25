import { z } from "zod";

/** Promo codes (client-safe). SQL private.normalize_promo_code reads them the same way. */

/** Why a code gives nothing. `invalid` also covers a code that never existed. */
export const PROMO_UNAVAILABLE_REASONS = ["invalid", "expired", "exhausted", "revoked"] as const;
export type PromoUnavailableReason = (typeof PROMO_UNAVAILABLE_REASONS)[number];

const PROMO_CODE_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The code in its stored form, or null when no invite can have it. Case and surrounding spaces don't count. */
export function normalizePromoCode(value: string): string | null {
  const code = value.trim().toLowerCase();
  return code.length >= 8 && code.length <= 64 && PROMO_CODE_PATTERN.test(code) ? code : null;
}

/** Body of POST /api/promo/claim. */
export const promoClaimSchema = z.strictObject({ code: z.string().min(1, "Enter a code").max(200) });
