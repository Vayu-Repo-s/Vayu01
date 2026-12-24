import "server-only";
import { createClient } from "@supabase/supabase-js";
import { publicEnv } from "@/lib/env";
import type { Database } from "./database.types";

/**
 * A publishable-key client whose session lives in memory for one request. It
 * never reads or writes cookies, so using an email proof can't replace the
 * session already in the browser. Create one per call, never share.
 */
export function createEphemeralClient() {
  return createClient<Database>(
    publicEnv.NEXT_PUBLIC_SUPABASE_URL,
    publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
        // No PKCE verifier cookie: links must work on another device.
        flowType: "implicit",
      },
    },
  );
}
