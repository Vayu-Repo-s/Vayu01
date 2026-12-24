import "server-only";
import type { AuthError } from "@supabase/supabase-js";

export type ProofFailure = "invalid-link" | "rate-limited" | "try-again";

/** Why an email proof was refused. Only `invalid-link` means the link is spent or wrong. */
export function proofFailure(error: AuthError): ProofFailure {
  if (error.status === 429) return "rate-limited";
  if (error.status === undefined || error.status === 0 || error.status >= 500) return "try-again";
  return "invalid-link";
}

/** Logs the code and status only: Auth messages and inputs can identify a user. */
export function warnAuth(event: string, error: AuthError): void {
  console.warn(`[auth] ${event}`, { code: error.code ?? null, status: error.status ?? null });
}
