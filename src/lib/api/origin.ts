/**
 * Cross-origin (CSRF) check for requests that change something with the
 * session cookie. Pure, so src/proxy.ts and the route handlers share it.
 *
 * SameSite=Lax cookies are still sent by another subdomain of the same site
 * (the marketing site, for one), so "same-site" is refused like "cross-site".
 */

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

export type OriginCheck = { kind: "allowed" } | { kind: "refused" };

const ALLOWED: OriginCheck = { kind: "allowed" };
const REFUSED: OriginCheck = { kind: "refused" };

/**
 * Paths that skip this check, in full. Only for endpoints that never read the
 * session: each authenticates its caller by a signature over the raw body, so
 * there is no cookie for another site to abuse. origin.test.ts lists them too.
 */
export const ORIGIN_EXEMPT_PATHS: ReadonlySet<string> = new Set(["/api/billing/webhooks/dodo"]);

/** The host the browser used: a reverse proxy passes it in X-Forwarded-Host, which a page can't set. */
function requestHost(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  return (forwarded || request.headers.get("host") || new URL(request.url).host).toLowerCase();
}

function originHost(origin: string): string | null {
  try {
    return new URL(origin).host.toLowerCase() || null;
  } catch {
    return null; // "null" or malformed
  }
}

export function checkRequestOrigin(request: Request): OriginCheck {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return ALLOWED;

  // The browser sets Sec-Fetch-Site itself and compares scheme, host and port.
  const site = request.headers.get("sec-fetch-site");
  if (site === "same-origin") return ALLOWED;
  // "none" (typed address, bookmark) says nothing about a write: fall through to Origin.
  if (site !== null && site !== "none") return REFUSED;

  // Browsers without Fetch Metadata, or a plain-http address. Every browser
  // sends Origin with a cross-origin write; without one it is not a browser,
  // so no cookie was attached behind the user's back.
  const origin = request.headers.get("origin");
  if (origin === null) return ALLOWED;
  return originHost(origin) === requestHost(request) ? ALLOWED : REFUSED;
}

/** The 403 body, in the shape of apiError. */
export const CROSS_ORIGIN_ERROR = {
  error: { code: "forbidden", message: "Cross-site request refused.", reason: "cross_origin" },
} as const;
