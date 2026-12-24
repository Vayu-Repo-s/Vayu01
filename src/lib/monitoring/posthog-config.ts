/**
 * PostHog settings, checked the same way in the browser and on the server.
 * Pure and dependency-free (next.config.ts loads it too): use relative imports only.
 */

export const POSTHOG_HOSTS = ["https://us.i.posthog.com", "https://eu.i.posthog.com"] as const;
export type PostHogHost = (typeof POSTHOG_HOSTS)[number];

export type PostHogConfig = { token: string; host: PostHogHost };

/** A project token is public and write-only; a personal key (phx_…) must never be used here. */
const PROJECT_TOKEN = /^phc_[A-Za-z0-9_-]{20,100}$/;

export function parsePostHogHost(value: string | undefined): PostHogHost | null {
  return POSTHOG_HOSTS.find((host) => host === value) ?? null;
}

/**
 * Whether product events may be sent, from NEXT_PUBLIC_POSTHOG_ANALYTICS_ENABLED.
 * Opt-in: only "true" turns them on, so an unset or mistyped value never sends
 * data. Error reports don't depend on it.
 */
export function isProductAnalyticsEnabled(enabled: string | undefined): boolean {
  return enabled?.trim().toLowerCase() === "true";
}

/** Null (monitoring off) unless both values are present and valid. */
export function parsePostHogConfig({ token, host }: { token: string | undefined; host: string | undefined }): PostHogConfig | null {
  const allowedHost = parsePostHogHost(host);
  if (allowedHost === null || token === undefined || !PROJECT_TOKEN.test(token)) return null;
  return { token, host: allowedHost };
}
