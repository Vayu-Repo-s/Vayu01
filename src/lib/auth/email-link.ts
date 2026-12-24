import { z } from "zod";
import { safeNextPath } from "@/lib/destinations";

/**
 * Client-safe. Auth emails carry their one-time proof in the URL fragment
 * (`/auth/reset-password#token_hash=…&type=recovery&next=…`). Browsers never
 * send a fragment, so a GET, prefetch or mail scanner can't use the proof up,
 * and it stays out of server logs and the Referer header.
 */
export const EMAIL_LINK_PATHS = {
  recovery: "/auth/reset-password",
  signup: "/auth/confirm",
} as const;

export type EmailLinkType = keyof typeof EMAIL_LINK_PATHS;

export type EmailLink = { tokenHash: string; next: string };

export const tokenHashSchema = z.string().regex(/^[A-Za-z0-9_-]{20,128}$/);

/** `next` is Supabase's RedirectTo: an absolute URL holding our own `?next=`. Its origin is ignored. */
function nextFromRedirect(redirectTo: string | null): string {
  if (redirectTo === null || !URL.canParse(redirectTo)) return "/";
  return safeNextPath(new URL(redirectTo).searchParams.get("next"));
}

/** Reads `window.location.hash`. Null when it isn't a complete link of this type. */
export function parseEmailLink({ hash, type }: { hash: string; type: EmailLinkType }): EmailLink | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const tokens = params.getAll("token_hash");
  if (tokens.length !== 1 || params.get("type") !== type) return null;
  const token = tokenHashSchema.safeParse(tokens[0]);
  if (!token.success) return null;
  return { tokenHash: token.data, next: nextFromRedirect(params.get("next")) };
}
