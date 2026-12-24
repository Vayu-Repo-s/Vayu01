import type { NextConfig } from "next";
import { securityHeaderRules } from "./src/lib/security/headers";

const nextConfig: NextConfig = {
  // Only the Dockerfile sets this; every other build keeps the default output.
  output: process.env.DOCKER_BUILD === "true" ? "standalone" : undefined,
  // Invitations, join codes, and auth callbacks can contain credentials.
  logging: {
    incomingRequests: {
      ignore: [/^\/(?:invite|join|login|auth|onboarding)(?:[/?]|$)/, /[?&](?:token|code)=/i],
    },
  },
  // Read once at build time: a changed Supabase or PostHog address needs a new build.
  headers: async () =>
    securityHeaderRules({
      production: process.env.NODE_ENV === "production",
      supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
      posthogToken: process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN,
      posthogHost: process.env.NEXT_PUBLIC_POSTHOG_HOST,
    }),
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
