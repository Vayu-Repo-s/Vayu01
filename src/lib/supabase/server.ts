import "server-only";
import { createServerClient } from "@supabase/ssr";
import { io } from "next/cache";
import { cookies } from "next/headers";
import { publicEnv } from "@/lib/env";
import type { Database } from "./database.types";

/**
 * Supabase client for Server Components, Server Actions and Route Handlers.
 * Runs as the signed-in user; RLS applies. Create one per request, never share.
 * With Cache Components, call this only inside a <Suspense> boundary.
 *
 * `oauthStart` adds `sb_flow_id` to the OAuth return address, so the callback
 * uses, and then clears, the PKCE verifier of its own attempt when several
 * tabs are signing in. Off elsewhere: it would also change auth email links.
 */
export async function createClient({ oauthStart = false }: { oauthStart?: boolean } = {}) {
  const cookieStore = await cookies();
  // Every auth call (getClaims, getUser) reads Date.now() to check token
  // expiry. With Partial Prefetching, cookies() can resolve during a runtime
  // prerender, where that read is refused; io() keeps the rest of this
  // request-time work out of every prerender. During a real request it
  // resolves immediately.
  await io();

  return createServerClient<Database>(
    publicEnv.NEXT_PUBLIC_SUPABASE_URL,
    publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    {
      auth: { experimental: { appendPkceFlowIdToRedirects: oauthStart } },
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            for (const { name, value, options } of cookiesToSet) {
              cookieStore.set(name, value, options);
            }
          } catch {
            // Server Components can't write cookies. The proxy refreshes the
            // session on every request, so this is safe to ignore.
          }
        },
      },
    },
  );
}
