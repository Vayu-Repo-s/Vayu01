import { safeNextPath } from "@/lib/destinations";

/** Client-safe. The fixed codes `/auth/callback` puts in `/login?error=…`; provider text is never passed on. */
export const OAUTH_FAILURE_MESSAGES = {
  google_cancelled: "Google sign-in was cancelled. Try again, or use your email and password.",
  google_failed: "Could not sign you in with Google. Please try again.",
} as const;

export type OAuthFailure = keyof typeof OAUTH_FAILURE_MESSAGES;

function isOAuthFailure(raw: unknown): raw is OAuthFailure {
  return typeof raw === "string" && Object.hasOwn(OAUTH_FAILURE_MESSAGES, raw);
}

/** The message for the login page's `error` search param. Null for anything but our own codes. */
export function oauthFailureMessage(raw: unknown): string | null {
  return isOAuthFailure(raw) ? OAUTH_FAILURE_MESSAGES[raw] : null;
}

/**
 * Ends in an empty fragment on purpose: Auth can repeat its error text in the
 * callback's fragment, and a browser carries that across a redirect without one.
 */
export function oauthFailurePath({ failure, next }: { failure: OAuthFailure; next: string }): string {
  return `/login?${new URLSearchParams({ next: safeNextPath(next), error: failure })}#`;
}
