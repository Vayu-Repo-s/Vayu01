import "server-only";
import { warnSync } from "./log";

/**
 * Which sync failures may be shown to people.
 *
 * `sync_runs.error` and `last_sync_error` are read by Owners/Admins, so they
 * only ever hold a message written for them: a SyncUserError, a StoreError or
 * BookkeepingError (fixed text naming the step), or Meta's own answer. The raw
 * database error goes to the server log through `logDatabaseError`.
 */

/** A sync failure whose message was written for the workspace's Owners/Admins. */
export class SyncUserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncUserError";
  }
}

export type DatabaseError = { message: string; code?: string; hint?: string | null };

/** `details` is left out on purpose: Postgres puts the failing row's values in it. */
export function logDatabaseError({ step, error }: { step: string; error: DatabaseError }): void {
  warnSync("database error", { step, code: error.code ?? null, message: error.message, hint: error.hint ?? null });
}

export const UNEXPECTED_SYNC_ERROR = "Sync stopped unexpectedly. Try again.";
