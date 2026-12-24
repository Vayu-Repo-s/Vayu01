import "server-only";
import { z } from "zod";

const serverEnvSchema = z.object({
  SUPABASE_SECRET_KEY: z.string().startsWith("sb_secret_"),
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;

/**
 * Parsed lazily so the app still boots before the secret key is filled in;
 * only code paths that need admin access fail, with a clear message.
 */
export function getServerEnv(): ServerEnv {
  const result = serverEnvSchema.safeParse({
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY,
  });
  if (!result.success) {
    throw new Error(
      "SUPABASE_SECRET_KEY is missing or invalid. Add it to .env.local " +
        "(Dashboard → Project Settings → API Keys).",
    );
  }
  return result.data;
}
