import "server-only";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { publicEnv } from "@/lib/env";
import { getServerEnv } from "@/lib/server-env";
import type { Database } from "./database.types";

/**
 * Privileged client using the secret key. BYPASSES RLS.
 * Server-only: use for trusted backend jobs (e.g. Meta sync), never with
 * user-controlled workspace ids without an explicit membership check.
 */
export function createAdminClient() {
  return createSupabaseClient<Database>(
    publicEnv.NEXT_PUBLIC_SUPABASE_URL,
    getServerEnv().SUPABASE_SECRET_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
}
