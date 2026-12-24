import "server-only";
import { z } from "zod";

/** Optional: without it, ad-set classification is skipped (sync is unaffected). */
const typesafeEnvSchema = z.object({ TYPESAFE_API_KEY: z.string().trim().min(1).optional() });

export function getTypesafeApiKey(): string | null {
  const result = typesafeEnvSchema.safeParse({ TYPESAFE_API_KEY: process.env.TYPESAFE_API_KEY || undefined });
  return result.success ? (result.data.TYPESAFE_API_KEY ?? null) : null;
}
