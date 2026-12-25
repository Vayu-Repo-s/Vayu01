import "server-only";
import { cookies, headers } from "next/headers";
import type { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { apiError } from "@/lib/api/http";
import { isBillingEnabled } from "@/lib/billing/config";
import { promoClientKey } from "@/lib/promo/client-key";
import { PROMO_UNAVAILABLE_REASONS, normalizePromoCode, type PromoUnavailableReason } from "@/lib/promo/code";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Promo invites (migration 20261225120543_promo_invites): a link that gives a
 * new account a longer free period instead of the 3-day trial.
 *
 * Looking a code up never uses it, so link previews are harmless. The code
 * waits in a cookie through sign-up, and only creating the first workspace
 * uses it. Never log a code.
 */
export const PROMO_COOKIE = "vayu-promo-code";

const SEVEN_DAYS_SECONDS = 60 * 60 * 24 * 7;
/** The window of private.promo_code_attempts. */
const THROTTLE_SECONDS = 15 * 60;

export type PromoOffer =
  | { kind: "available"; freeDays: number }
  | { kind: "unavailable"; reason: PromoUnavailableReason }
  /** Too many unknown codes from this visitor. */
  | { kind: "throttled" }
  | { kind: "error" };

const previewSchema = z.tuple([
  z.discriminatedUnion("reason", [
    z.strictObject({ valid: z.literal(true), free_days: z.number().int().positive(), reason: z.literal("ok") }),
    z.strictObject({
      valid: z.literal(false),
      free_days: z.null(),
      reason: z.enum([...PROMO_UNAVAILABLE_REASONS, "throttled"]),
    }),
  ]),
]);

/** What a code gives right now, without using it. With billing off there are no promos. */
export async function checkPromoCode({
  code,
  requestHeaders,
}: {
  code: string;
  requestHeaders: Headers;
}): Promise<PromoOffer> {
  const normalized = normalizePromoCode(code);
  if (!isBillingEnabled() || normalized === null) return { kind: "unavailable", reason: "invalid" };
  let admin: ReturnType<typeof createAdminClient>;
  let clientKey: string;
  try {
    admin = createAdminClient();
    clientKey = promoClientKey(requestHeaders);
  } catch {
    return { kind: "error" };
  }
  const { data, error } = await admin.rpc("preview_promo_invite", { p_code: normalized, p_client_key: clientKey });
  if (error) return { kind: "error" };
  const parsed = previewSchema.safeParse(data);
  if (!parsed.success) return { kind: "error" };
  const [row] = parsed.data;
  if (row.valid) return { kind: "available", freeDays: row.free_days };
  return row.reason === "throttled" ? { kind: "throttled" } : { kind: "unavailable", reason: row.reason };
}

/** For Server Components, inside <Suspense>: what the code in a /claim/[code] link gives. */
export async function getPromoOfferForCode(code: string): Promise<PromoOffer> {
  return checkPromoCode({ code, requestHeaders: await headers() });
}

/**
 * For Server Components, inside <Suspense>: the offer the visitor claimed
 * earlier, or `none`. It doesn't say whether this account may use it: an
 * account that already had a trial is refused when it creates the workspace.
 */
export async function getClaimedPromoOffer(): Promise<PromoOffer | { kind: "none" }> {
  const code = (await cookies()).get(PROMO_COOKIE)?.value;
  if (code === undefined || !isBillingEnabled()) return { kind: "none" };
  return getPromoOfferForCode(code);
}

type CookieTarget = { request: NextRequest; response: NextResponse };

/** HttpOnly: pages read the offer on the server, and scripts never need the code. */
export function setPromoCookie({ request, response, code }: CookieTarget & { code: string }): void {
  response.cookies.set(PROMO_COOKIE, code, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: request.nextUrl.protocol === "https:",
    maxAge: SEVEN_DAYS_SECONDS,
  });
}

export function clearPromoCookie({ request, response }: CookieTarget): void {
  response.cookies.set(PROMO_COOKIE, "", {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: request.nextUrl.protocol === "https:",
    maxAge: 0,
    expires: new Date(0),
  });
}

export function promoThrottledResponse(): NextResponse {
  return apiError(
    "throttled",
    "Too many wrong codes. Try again in 15 minutes.",
    { reason: "promo_throttled", retry_after_seconds: THROTTLE_SECONDS },
    { "Retry-After": String(THROTTLE_SECONDS) },
  );
}
