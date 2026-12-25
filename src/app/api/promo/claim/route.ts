import { NextResponse, type NextRequest } from "next/server";
import { apiError, crossOriginError, readJson } from "@/lib/api/http";
import { normalizePromoCode, promoClaimSchema, type PromoUnavailableReason } from "@/lib/promo/code";
import { checkPromoCode, clearPromoCookie, promoThrottledResponse, setPromoCookie } from "@/lib/promo/promo";

const NO_STORE = { "Cache-Control": "no-store" };

const MESSAGES: Record<PromoUnavailableReason, string> = {
  invalid: "This invite link isn't valid.",
  expired: "This invite has expired.",
  exhausted: "This invite has already been used.",
  revoked: "This invite is no longer available.",
};

function unavailable(reason: PromoUnavailableReason): NextResponse {
  return apiError(reason === "invalid" ? "not_found" : "conflict", MESSAGES[reason], { reason }, NO_STORE);
}

/**
 * POST /api/promo/claim (public: claiming comes before signing up)
 *      Body: { code }
 *      Checks a promo code and remembers it for 7 days in an HttpOnly cookie,
 *      which POST /api/workspaces uses for the visitor's first workspace. The
 *      invite itself isn't used here. An earlier claim stays when this one
 *      fails.
 *
 * Responses: 200 { free_days }; 400 invalid body; 404 reason invalid (also
 * for every code while billing is off); 409 reason expired | exhausted |
 * revoked; 429 reason promo_throttled after 10 unknown codes in 15 minutes
 * from one address, with Retry-After.
 */
export async function POST(request: NextRequest) {
  const body = await readJson(request, promoClaimSchema);
  if (body.kind === "error") return body.response;
  const code = normalizePromoCode(body.data.code);
  if (code === null) return unavailable("invalid");

  const offer = await checkPromoCode({ code, requestHeaders: request.headers });
  switch (offer.kind) {
    case "available": {
      const response = NextResponse.json({ free_days: offer.freeDays }, { headers: NO_STORE });
      setPromoCookie({ request, response, code });
      return response;
    }
    case "unavailable":
      return unavailable(offer.reason);
    case "throttled":
      return promoThrottledResponse();
    case "error":
      return apiError("server_error", "Could not check this invite. Try again.");
    default: {
      const unreachable: never = offer;
      return unreachable;
    }
  }
}

/**
 * DELETE /api/promo/claim (public)
 *        Forgets the claimed code, so the visitor can start the normal trial.
 *
 * Responses: 200 { cleared: true }, also when there was nothing to forget.
 */
export async function DELETE(request: NextRequest) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const response = NextResponse.json({ cleared: true }, { headers: NO_STORE });
  clearPromoCookie({ request, response });
  return response;
}
