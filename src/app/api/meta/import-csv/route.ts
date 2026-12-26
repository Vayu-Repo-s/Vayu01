import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { apiError, crossOriginError, findManageableConnection, requireUser } from "@/lib/api/http";
import { requireActiveBilling } from "@/lib/billing/guard";
import { parseMetaAdsCsv } from "@/lib/meta/csv";
import { planImport } from "@/lib/meta/plan";
import { checkImportPlacement, ParentConflictError, writeImportPlan, type PlacementCheck } from "@/lib/meta/store";
import { PURCHASE_ACTION_TYPES } from "@/lib/meta/types";
import { forgetSyncedDays } from "@/lib/meta/synced-days";
import { broadcastMetricsUpdated } from "@/lib/realtime/broadcast";
import { reportServerError, type MonitoringContext } from "@/lib/monitoring/posthog-server";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * POST /api/meta/import-csv (Owner/Admin), multipart/form-data:
 *   file           Ads Manager export: level Ads, Breakdown Day, with
 *                  Campaign ID / Ad set ID / Ad ID columns; at most 9 MB
 *   connection_id  the Meta connection the ads belong to
 *   workspace_id   optional; a connection of another workspace is then a 404,
 *                  even one the caller also manages
 *
 * Idempotent: rows upsert on (ad_id, date), so importing the same file twice
 * changes nothing. A row for an ad-day replaces whatever was there.
 * Works with or without a saved token and never calls Meta. A file whose
 * campaigns, ad sets or ads belong to another ad account of the workspace is
 * a 409 `wrong_ad_account`; one that puts a saved ad set or ad under another
 * parent of the same account is a 422. Neither writes anything.
 * If another import or sync saves a clashing parent after that check, the
 * database refuses the move and the answer is a 409 `import_conflict`: steps
 * saved before it are kept (no rollback), but never any daily metrics.
 */

export const maxDuration = 120;

/**
 * Below Next's 10 MB request cap (experimental.proxyClientMaxBodySize), which
 * cuts a larger body short without an error: this check must be the one that
 * answers. The extra 1 MB leaves room for the multipart envelope.
 */
const MAX_FILE_BYTES = 9 * 1024 * 1024;
/** Room for the multipart envelope around a full-size file. */
const MAX_REQUEST_BYTES = MAX_FILE_BYTES + 64 * 1024;
const fileTooLarge = () => apiError("invalid_request", "The file is larger than 9 MB. Export a shorter date range.");
const REPORT: MonitoringContext = { code: "csv_import_failed", route: "/api/meta/import-csv", routeType: "route" };
const connectionIdSchema = z.coerce.number().int().positive();
const workspaceIdSchema = z.coerce.number().int().positive().optional();

export async function POST(request: NextRequest) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;

  // Past Next's cap the body arrives cut short and can't be parsed, so the
  // declared size must answer first. The file's own size is checked below.
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) return fileTooLarge();

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return apiError("invalid_request", "Send multipart/form-data with `file` and `connection_id`.");
  }
  const connectionId = connectionIdSchema.safeParse(form.get("connection_id"));
  if (!connectionId.success) return apiError("invalid_request", "connection_id is required.");
  const workspaceId = workspaceIdSchema.safeParse(form.get("workspace_id") ?? undefined);
  if (!workspaceId.success) return apiError("invalid_request", "workspace_id must be a workspace id.");
  const file = form.get("file");
  if (!(file instanceof File)) return apiError("invalid_request", "file is required.");
  if (file.size === 0) return apiError("invalid_request", "The file is empty.");
  if (file.size > MAX_FILE_BYTES) return fileTooLarge();

  const found = await findManageableConnection(auth.supabase, connectionId.data, workspaceId.data);
  if (found.kind === "error") return found.response;
  const paused = await requireActiveBilling({ supabase: auth.supabase, workspaceId: found.connection.workspace_id });
  if (paused !== null) return paused;
  const connection = found.connection;

  const { data: settings, error: settingsError } = await auth.supabase
    .from("workspace_settings")
    .select("purchase_action_type")
    .eq("workspace_id", connection.workspace_id)
    .single();
  if (settingsError) return apiError("server_error", "Could not load workspace settings.");
  const purchaseActionType = PURCHASE_ACTION_TYPES.find((t) => t === settings.purchase_action_type);
  if (purchaseActionType === undefined) return apiError("server_error", "Unsupported purchase_action_type in settings.");

  const parsed = parseMetaAdsCsv({ text: await file.text(), purchaseActionType });
  if (parsed.kind === "error") return apiError("unprocessable", "The CSV could not be imported.", { errors: parsed.errors });

  const warnings = [...parsed.warnings];
  if (parsed.currency !== null && connection.currency !== null && parsed.currency !== connection.currency) {
    return apiError("unprocessable", `The file is in ${parsed.currency} but this connection uses ${connection.currency}.`);
  }
  if (parsed.currency === null && connection.currency === null) {
    warnings.push("No currency found in the file; set the connection currency so spend is labelled correctly.");
  }

  const plan = planImport(parsed.rows);
  if (plan.kind === "conflict") return apiError("unprocessable", "The CSV has conflicting rows.", { errors: plan.errors });

  let placement: PlacementCheck;
  try {
    placement = await checkImportPlacement({
      db: auth.supabase,
      workspaceId: connection.workspace_id,
      connectionId: connection.id,
      plan,
    });
  } catch (error) {
    reportServerError(error, REPORT);
    return apiError("server_error", "Could not check which ad account the file belongs to. Nothing was imported.");
  }
  switch (placement.kind) {
    case "ok":
      break;
    case "wrong_account":
      return apiError("conflict", "This file has ads that belong to another ad account in this workspace. Choose that account, or export the right one.", {
        reason: "wrong_ad_account",
      });
    case "moved":
      return apiError("unprocessable", "The CSV doesn't match the ads already saved for this account.", { errors: placement.errors });
    default: {
      const unreachable: never = placement;
      return unreachable;
    }
  }

  if (connection.currency === null && parsed.currency !== null) {
    const { error } = await auth.supabase
      .from("meta_connections")
      .update({ currency: parsed.currency })
      .eq("id", connection.id);
    if (error) return apiError("server_error", "Could not save the connection currency.");
  }

  // Writes use the service role: `authenticated` has no write grants on the
  // ad tree or metrics. The user's right to this workspace was checked above.
  const admin = createAdminClient();
  const syncedAt = new Date().toISOString();
  let rowsUpserted: number;
  try {
    // First, so a failed import can't leave the file's numbers marked as Meta's.
    await forgetSyncedDays({
      db: admin,
      workspaceId: connection.workspace_id,
      connectionId: connection.id,
      dates: plan.days.map((d) => d.date),
    });
    rowsUpserted = await writeImportPlan({
      db: admin,
      workspaceId: connection.workspace_id,
      connectionId: connection.id,
      plan,
      syncedAt,
    });
  } catch (error) {
    if (error instanceof ParentConflictError) {
      return apiError(
        "conflict",
        "The import stopped because another import or sync saved some of these ads under a different ad account, campaign or ad set. No saved ads were moved and no daily results from this file were saved, but some of its campaigns, ad sets or ads may have been. Check the file and the chosen account before trying again.",
        { reason: "import_conflict" },
      );
    }
    reportServerError(error, REPORT);
    return apiError("server_error", "Import stopped while saving. Re-importing the same file is safe: rows are replaced, never duplicated.");
  }

  await broadcastMetricsUpdated({
    db: admin,
    workspaceId: connection.workspace_id,
    payload: { connection_id: connection.id, synced_at: syncedAt, source: "csv_import" },
  });

  const dates = plan.days.map((d) => d.date).sort();
  return NextResponse.json({
    rows_upserted: rowsUpserted,
    campaigns: plan.campaigns.length,
    ad_sets: plan.adSets.length,
    ads: plan.ads.length,
    date_from: dates[0] ?? null,
    date_to: dates.at(-1) ?? null,
    skipped_rows: parsed.skippedRows,
    warnings,
  });
}
