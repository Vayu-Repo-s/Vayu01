/**
 * Rules for when a sync may start. The same rules are enforced atomically in
 * the database by claimManualSync() (a conditional UPDATE); this pure version
 * gives the caller a precise reason and is what the unit tests cover.
 */

/** Manual "Sync now" may run at most once per 5 minutes per connection. */
export const MANUAL_SYNC_COOLDOWN_MS = 5 * 60 * 1000;
/** A run still marked `syncing` after this long is treated as crashed. */
export const STALE_SYNC_MS = 15 * 60 * 1000;

export type SyncGateState = {
  status: "never_synced" | "syncing" | "ok" | "delayed" | "error";
  lastManualSyncAt: Date | null;
  nextSyncAllowedAt: Date | null;
  /** meta_connections.updated_at: when status last changed. */
  updatedAt: Date;
};

export type SyncGateDecision =
  | { kind: "allowed" }
  | { kind: "cooldown"; retryAt: Date }
  | { kind: "throttled"; retryAt: Date }
  | { kind: "in_progress" };

export function evaluateManualSync({
  state,
  now,
  daysMissing = false,
}: {
  state: SyncGateState;
  now: Date;
  /** Days of the sync window were never read: the next run may start at once, unless the last one failed. */
  daysMissing?: boolean;
}): SyncGateDecision {
  if (state.status === "syncing" && now.getTime() - state.updatedAt.getTime() < STALE_SYNC_MS) {
    return { kind: "in_progress" };
  }
  if (state.nextSyncAllowedAt !== null && state.nextSyncAllowedAt.getTime() > now.getTime()) {
    return { kind: "throttled", retryAt: state.nextSyncAllowedAt };
  }
  // After a failure (an expired token, say) the wait stays, so repeated clicks
  // don't keep calling Meta.
  const skipCooldown = daysMissing && state.status !== "error";
  if (!skipCooldown && state.lastManualSyncAt !== null) {
    const retryAt = new Date(state.lastManualSyncAt.getTime() + MANUAL_SYNC_COOLDOWN_MS);
    if (retryAt.getTime() > now.getTime()) return { kind: "cooldown", retryAt };
  }
  return { kind: "allowed" };
}

/** Thresholds for the conditional UPDATE that claims a manual sync. */
export function manualSyncClaimCutoffs(now: Date): { cooldownCutoff: string; staleCutoff: string; nowIso: string } {
  return {
    cooldownCutoff: new Date(now.getTime() - MANUAL_SYNC_COOLDOWN_MS).toISOString(),
    staleCutoff: new Date(now.getTime() - STALE_SYNC_MS).toISOString(),
    nowIso: now.toISOString(),
  };
}
