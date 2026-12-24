import { parsePostHogConfig } from "../monitoring/posthog-config";

/**
 * Security headers for next.config.ts. Pure; relative imports only, because
 * the config is loaded outside the app's path aliases.
 *
 * No nonces: they would make every page dynamic, which rules out Cache
 * Components' static shells, so inline scripts (Next's own) stay allowed. The
 * policy still limits where scripts load from, where data can go and who can
 * frame the app.
 */

type Header = { key: string; value: string };
export type HeaderRule = { source: string; headers: Header[] };

export type HeaderEnv = {
  production: boolean;
  supabaseUrl: string | undefined;
  posthogToken: string | undefined;
  posthogHost: string | undefined;
};

/** The Supabase origin for fetch, and its WebSocket twin for Realtime. */
function supabaseSources(value: string | undefined): { sources: string[]; secure: boolean } {
  if (value === undefined || !URL.canParse(value)) return { sources: [], secure: true };
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") return { sources: [], secure: true };
  const secure = url.protocol === "https:";
  return { sources: [url.origin, `${secure ? "wss" : "ws"}://${url.host}`], secure };
}

export function contentSecurityPolicy({ production, supabaseUrl, posthogToken, posthogHost }: HeaderEnv): string {
  const supabase = supabaseSources(supabaseUrl);
  const posthog = parsePostHogConfig({ token: posthogToken, host: posthogHost });
  const directives: [string, string[]][] = [
    ["default-src", ["'self'"]],
    // React's development build needs eval for its error overlays.
    ["script-src", ["'self'", "'unsafe-inline'", ...(production ? [] : ["'unsafe-eval'"])]],
    ["style-src", ["'self'", "'unsafe-inline'"]],
    // Meta thumbnails and pasted avatar links come from many https hosts.
    ["img-src", ["'self'", "https:", "data:", "blob:"]],
    ["media-src", ["'self'", "https:"]],
    ["font-src", ["'self'"]],
    ["connect-src", ["'self'", ...supabase.sources, ...(posthog === null ? [] : [posthog.host]), ...(production ? [] : ["ws:"])]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'self'"]],
    // "Continue with Google" pressed before the page's JavaScript has loaded is a
    // plain form post, and browsers check every redirect that follows it.
    ["form-action", ["'self'", ...supabase.sources.slice(0, 1), "https://accounts.google.com"]],
    ["frame-ancestors", ["'none'"]],
  ];
  const policy = directives.map(([name, values]) => `${name} ${values.join(" ")}`);
  // With a local http Supabase, upgrading would break `next start`.
  if (production && supabase.secure) policy.push("upgrade-insecure-requests");
  return policy.join("; ");
}

/**
 * Pages that carry an invite, a join code or an emailed proof. `same-origin`
 * sends no referrer to any other site, like `no-referrer`, but keeps a real
 * Origin on form posts: Next refuses a server action whose Origin is "null",
 * which would break sign-in before the page's JavaScript has loaded.
 */
const PRIVATE_LINK_PAGES = ["/invite", "/join", "/onboarding", "/login", "/auth/:path*"] as const;

export function securityHeaderRules(env: HeaderEnv): HeaderRule[] {
  return [
    {
      source: "/:path*",
      headers: [
        { key: "X-Frame-Options", value: "DENY" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ...(env.production ? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" }] : []),
      ],
    },
    {
      // Uploaded and generated avatar files answer with their own, stricter
      // `default-src 'none'; sandbox`, which a rule here would replace.
      source: "/((?!api/workspaces/[^/]+/avatars/|peeps/).*)",
      headers: [{ key: "Content-Security-Policy", value: contentSecurityPolicy(env) }],
    },
    ...PRIVATE_LINK_PAGES.map((source) => ({ source, headers: [{ key: "Referrer-Policy", value: "same-origin" }] })),
  ];
}
