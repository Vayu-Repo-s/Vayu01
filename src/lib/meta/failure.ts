import "server-only";
import { BookkeepingError } from "./bookkeeping";
import { SyncUserError, UNEXPECTED_SYNC_ERROR } from "./errors";
import { MetaApiError } from "./graph";
import { warnSync } from "./log";
import { UtilizationStop } from "./rate-limit";
import { ParentConflictError, StoreError } from "./store";

/**
 * How a sync failure is shown and whether it is worth an error report.
 * `message` is always safe to store in `sync_runs.error` / `last_sync_error`:
 * an error of an unknown kind is logged and replaced by a fixed text.
 */
export function describeSyncFailure(error: unknown): { message: string; unexpected: boolean } {
  if (error instanceof MetaApiError || error instanceof UtilizationStop) return { message: error.message, unexpected: false };
  if (error instanceof SyncUserError || error instanceof ParentConflictError) return { message: error.message, unexpected: false };
  // Fixed text too, but the database refusing our own query is a fault.
  if (error instanceof StoreError || error instanceof BookkeepingError) return { message: error.message, unexpected: true };
  warnSync("unexpected error", { error: error instanceof Error ? `${error.name}: ${error.message}` : "unknown" });
  return { message: UNEXPECTED_SYNC_ERROR, unexpected: true };
}
