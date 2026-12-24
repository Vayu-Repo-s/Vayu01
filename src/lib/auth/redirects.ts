import "server-only";
import { EMAIL_LINK_PATHS, type EmailLinkType } from "./email-link";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The app's own origin, from `APP_URL`. Never taken from a request header,
 * which the caller controls. Undefined when unset or unusable.
 */
export function getAppOrigin(): string | undefined {
  const raw = process.env.APP_URL?.trim();
  if (!raw) return process.env.NODE_ENV === "production" ? undefined : "http://localhost:3000";
  if (!URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  const allowed = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
  return allowed ? url.origin : undefined;
}

/**
 * RedirectTo for an auth email. It only carries `next`: the templates build
 * the link itself from Supabase's Site URL. Without a trusted origin the link
 * still works, and the user lands on `/` afterwards.
 */
export function emailRedirect({ type, next }: { type: EmailLinkType; next: string }): string | undefined {
  const origin = getAppOrigin();
  if (origin === undefined) return undefined;
  return `${origin}${EMAIL_LINK_PATHS[type]}?next=${encodeURIComponent(next)}`;
}
