import { after, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { retryPendingCleanup } from "@/lib/account/cleanup";
import { apiError, findManageableConnection, readJson, requireUser } from "@/lib/api/http";
import { requireActiveBilling } from "@/lib/billing/guard";
import { reconcileStaleSyncs } from "@/lib/meta/bookkeeping";
import { CSV_ONLY_MESSAGE } from "@/lib/meta/connection-mode";
import { evaluateManualSync, manualSyncClaimCutoffs } from "@/lib/meta/sync-guards";
import { runMetaSync } from "@/lib/meta/sync-service";
import { readSyncProgress, readSyncWindowSettings } from "@/lib/meta/synced-days";
import { captureServerException, reportServerError } from "@/lib/monitoring/posthog-server";
import { createAdminClient } from "@/lib/supabase/admin";
import { isZernioEnabled, zernioDisabledResponse } from "@/lib/zernio/env";

/**
 * POST /api/meta/sync (Owner/Admin): "Sync now".
 * Body: { connection_id, workspace_id? } (with workspace_id, a connection of
 * another workspace is a 404, even one the caller also manages)
 * A CSV-only account is a 422 with reason `csv_only`; a "Connect Meta" account
 * on a server without `ZERNIO_API_KEY` a 503 with reason `zernio_disabled`.
 *
 * Claims the connection with one conditional UPDATE (5-minute cooldown on
 * last_manual_sync_at, Meta backoff via next_sync_allowed_at, no overlapping
 * run), so two clicks can never start two syncs. While days of the workspace's
 * sync window (`meta_sync_days`) were never read, the cooldown applies only
 * after a failed sync (status `error`): a wider window, or a long backfill that
 * stopped at its time budget, may continue at once. The other two rules always
 * apply.
 *
 * Responds 202 and, after the response, runs the Insights sync first: only the
 * days that are missing or not settled yet (sync-plan.ts), saved and
 * broadcast as `metrics_updated` on `workspace:<id>` as soon as it is done,
 * then incremental ad-metadata hydration, which never undoes the Insights if
 * Meta throttles it. Progress is in sync_runs.
 *
 * Before claiming, syncs abandoned past the lease window (after() killed by a
 * timeout or restart) are resolved: their runs become `failed` and a stuck
 * `syncing` connection becomes `error`, so nothing stays "running" forever.
 */

export const maxDuration = 300;

const bodySchema = z.object({
  connection_id: z.coerce.number().int().positive(),
  workspace_id: z.coerce.number().int().positive().optional(),
});

export async function POST(request: NextRequest) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const body = await readJson(request, bodySchema);
  if (body.kind === "error") return body.response;

  // Authorisation through RLS (owner/admin only); the claim itself uses the
  // admin client because `authenticated` can't write sync state columns.
  const found = await findManageableConnection(auth.supabase, body.data.connection_id, body.data.workspace_id);
  if (found.kind === "error") return found.response;
  const paused = await requireActiveBilling({ supabase: auth.supabase, workspaceId: found.connection.workspace_id });
  if (paused !== null) return paused;
  // Before the admin client or any provider call, so nothing changes.
  if (found.connection.mode === "csv_only") return apiError("unprocessable", CSV_ONLY_MESSAGE, { reason: "csv_only" });
  if (found.connection.provider === "zernio" && !isZernioEnabled()) return zernioDisabledResponse();
  const connectionId = found.connection.id;

  const now = new Date();
  const { cooldownCutoff, staleCutoff, nowIso } = manualSyncClaimCutoffs(now);
  const admin = createAdminClient();
  try {
    await reconcileStaleSyncs({ db: admin, connectionId, now });
  } catch (error) {
    reportServerError(error, { code: "sync_bookkeeping_failed", route: "/api/meta/sync", routeType: "route" });
    return apiError("server_error", "Could not check earlier syncs.");
  }
  let daysMissing: boolean;
  try {
    const progress = await readSyncProgress({
      db: auth.supabase,
      connectionId,
      timeZone: found.connection.timezone_name,
      settings: await readSyncWindowSettings({ db: auth.supabase, workspaceId: found.connection.workspace_id }),
      now,
    });
    daysMissing = progress.pending_backfill_days > 0;
  } catch (error) {
    reportServerError(error, { code: "sync_bookkeeping_failed", route: "/api/meta/sync", routeType: "route" });
    return apiError("server_error", "Could not check which days are already synced.");
  }
  // The status is checked inside the UPDATE, so a sync that fails meanwhile counts.
  const cooldownRule =
    `or(last_manual_sync_at.is.null,last_manual_sync_at.lte."${cooldownCutoff}"` +
    (daysMissing ? ",status.neq.error)," : "),");
  const { data: claimed, error: claimError } = await admin
    .from("meta_connections")
    .update({ status: "syncing", last_manual_sync_at: nowIso })
    .eq("id", connectionId)
    .or(
      `and(${cooldownRule}` +
        `or(next_sync_allowed_at.is.null,next_sync_allowed_at.lte."${nowIso}"),` +
        `or(status.neq.syncing,updated_at.lte."${staleCutoff}"))`,
    )
    .select("id, workspace_id");
  if (claimError) return apiError("server_error", "Could not start the sync.");

  if (claimed.length === 0) {
    const { data: state } = await admin
      .from("meta_connections")
      .select("status, last_manual_sync_at, next_sync_allowed_at, updated_at")
      .eq("id", connectionId)
      .single();
    if (state === null) return apiError("not_found", "Connection not found.");
    const decision = evaluateManualSync({
      now,
      daysMissing,
      state: {
        status: state.status,
        lastManualSyncAt: state.last_manual_sync_at ? new Date(state.last_manual_sync_at) : null,
        nextSyncAllowedAt: state.next_sync_allowed_at ? new Date(state.next_sync_allowed_at) : null,
        updatedAt: new Date(state.updated_at),
      },
    });
    const retryHeader = (retryAt: Date) => ({
      "Retry-After": String(Math.max(1, Math.ceil((retryAt.getTime() - now.getTime()) / 1000))),
    });
    switch (decision.kind) {
      case "cooldown":
        return apiError(
          "cooldown",
          "Sync now can run once every 5 minutes.",
          { retry_at: decision.retryAt.toISOString() },
          retryHeader(decision.retryAt),
        );
      case "throttled":
        return apiError(
          "throttled",
          "Meta asked us to slow down; syncing resumes automatically.",
          { retry_at: decision.retryAt.toISOString() },
          retryHeader(decision.retryAt),
        );
      case "in_progress":
      case "allowed": // lost a race with another request
        return apiError("conflict", "A sync is already running.");
      default: {
        const unreachable: never = decision;
        return unreachable;
      }
    }
  }

  after(async () => {
    try {
      await runMetaSync({ connectionId, includeTree: true, insights: "backfill" });
    } catch (error) {
      // runMetaSync records its own failures; this only covers a crash in that
      // bookkeeping, so the connection never stays stuck in `syncing`.
      await admin
        .from("meta_connections")
        .update({ status: "error", last_sync_error: "Sync stopped unexpectedly. Try again." })
        .eq("id", connectionId)
        .eq("status", "syncing");
      await captureServerException(error, { code: "sync_bookkeeping_failed", route: "/api/meta/sync", routeType: "route" });
    }
    // Nothing runs on a schedule yet, so a sync also picks up what a deletion left undone.
    await retryPendingCleanup({ db: admin, route: "/api/meta/sync" });
  });

  return NextResponse.json(
    { status: "started", connection_id: connectionId, started_at: nowIso },
    { status: 202 },
  );
}
