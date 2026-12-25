import "server-only";
import { z } from "zod";
import { apiError } from "@/lib/api/http";

/** Optional: without it, "Connect Meta" is off; pasted tokens and CSV import still work. */
const zernioEnvSchema = z.object({ ZERNIO_API_KEY: z.string().trim().min(1).optional() });

/** One key reaches every customer's login, so it never leaves the server. */
export function getZernioApiKey(): string | null {
  const result = zernioEnvSchema.safeParse({ ZERNIO_API_KEY: process.env.ZERNIO_API_KEY || undefined });
  return result.success ? (result.data.ZERNIO_API_KEY ?? null) : null;
}

export function isZernioEnabled(): boolean {
  return getZernioApiKey() !== null;
}

export const ZERNIO_DISABLED_MESSAGE = "Connect Meta isn't set up on this server.";

/** Answer it only after the role checks, so it tells an outsider nothing. */
export function zernioDisabledResponse() {
  return apiError("unavailable", ZERNIO_DISABLED_MESSAGE, { reason: "zernio_disabled" });
}
