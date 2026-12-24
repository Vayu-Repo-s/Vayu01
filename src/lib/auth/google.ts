import "server-only";
import { getAppOrigin } from "./redirects";

export const OAUTH_CALLBACK_PATH = "/auth/callback";

/**
 * Off until `GOOGLE_SIGN_IN_ENABLED=true`. Supabase answers a disabled provider
 * with a bare JSON error page, so the button must not show before Google is
 * switched on there.
 */
export function isGoogleSignInEnabled(): boolean {
  return process.env.GOOGLE_SIGN_IN_ENABLED?.trim() === "true" && getAppOrigin() !== undefined;
}

/** Where Supabase sends the browser back to. `next` is always present: the redirect allow list expects it. */
export function oauthRedirect(next: string): string | undefined {
  const origin = getAppOrigin();
  if (origin === undefined) return undefined;
  return `${origin}${OAUTH_CALLBACK_PATH}?next=${encodeURIComponent(next)}`;
}
