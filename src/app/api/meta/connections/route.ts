import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { apiError, readJson, requireManager, requireUser } from "@/lib/api/http";
import { requireActiveBilling } from "@/lib/billing/guard";
import { CONNECTION_COLUMNS, META_CONNECTION_MODES, connectionMode, presentConnection } from "@/lib/meta/connection-mode";
import { readHydrationStatus } from "@/lib/meta/hydration-status";
import { readSyncProgress, readSyncWindowSettings } from "@/lib/meta/synced-days";
import { reportServerError } from "@/lib/monitoring/posthog-server";
import { createAdminClient } from "@/lib/supabase/admin";
import { readPendingRemoval } from "@/lib/zernio/binding";
import { isZernioEnabled } from "@/lib/zernio/env";
import { removePendingLogin } from "@/lib/zernio/removal";

/**
 * POST /api/meta/connections (Owner/Admin)
 * Create or update the Meta ad account connection of a workspace and store
 * its access token in Supabase Vault (set_meta_token). The token is never
 * returned or logged; responses only say whether one is saved, plus the
 * account's `provider`, `mode` and `capabilities` (see connection-mode.ts).
 *
 * Body: { workspace_id, ad_account_id ("act_123" or "123"), display_name?,
 *         currency?, mode?, access_token?, token_expires_at? }
 * mode "csv_only": create an account without a token (or edit one that has
 *   none). It takes no token fields, and an account that already reaches Meta
 *   is a 409 `api_account_exists`, left untouched.
 * mode "api" or omitted: access_token is required when creating; optional
 *   when updating details. A token given for a CSV-only or "Connect Meta"
 *   account becomes its source and keeps its history.
 * 201 or 200 { connection, zernio_access_removed }: true or false when the
 *   token replaced the workspace's last "Connect Meta" account, so its Facebook
 *   login had to be removed (as in the disconnect route), else null.
 *
 * GET /api/meta/connections?workspace_id=1 lists the workspace's connections,
 * each with `pending_hydration_count` (ads still missing metadata) and
 * `last_hydration_note` (why the last metadata run stopped, or null), plus
 * `synced_days_count` and `pending_backfill_days`: how many days of the
 * workspace's sync window were already read from Meta and how many never were
 * (all four are 0 or null for a CSV-only account). Next to the list:
 * `meta_sync_days`, that window in days;
 * `zernio_enabled`: whether this server offers "Connect Meta"; and
 * `zernio_pending_removal`: whether a Facebook login Vayu let go of still has
 * to be removed at Zernio (POST /api/meta/zernio/remove-access retries it).
 */

const bodySchema = z
  .object({
    workspace_id: z.coerce.number().int().positive(),
    ad_account_id: z
      .string()
      .trim()
      .regex(/^(act_)?\d{1,30}$/, 'ad_account_id must look like "act_1234567890"')
      .transform((v) => (v.startsWith("act_") ? v : `act_${v}`)),
    display_name: z.string().trim().min(1).max(120).optional(),
    currency: z
      .string()
      .trim()
      .transform((v) => v.toUpperCase())
      .pipe(z.string().regex(/^[A-Z]{3}$/, "currency must be a 3-letter ISO code"))
      .optional(),
    access_token: z.string().trim().min(20, "access_token looks too short").max(4096).optional(),
    token_expires_at: z.iso.datetime({ offset: true }).optional(),
    mode: z.enum(META_CONNECTION_MODES).optional(),
  })
  .superRefine((body, ctx) => {
    if (body.mode !== "csv_only") return;
    for (const field of ["access_token", "token_expires_at"] as const) {
      if (body[field] !== undefined) {
        ctx.addIssue({ code: "custom", path: [field], message: `${field} is not allowed for a CSV-only account` });
      }
    }
  });

export async function GET(request: NextRequest) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;

  const workspaceId = z.coerce.number().int().positive().safeParse(request.nextUrl.searchParams.get("workspace_id"));
  if (!workspaceId.success) return apiError("invalid_request", "workspace_id is required.");
  const manager = await requireManager({ supabase: auth.supabase, userId: auth.userId, workspaceId: workspaceId.data });
  if (manager.kind === "error") return manager.response;

  const { data, error } = await auth.supabase
    .from("meta_connections")
    .select(CONNECTION_COLUMNS)
    .eq("workspace_id", workspaceId.data)
    .order("id");
  if (error) return apiError("server_error", "Could not load connections.");
  const db = auth.supabase;
  try {
    const settings = await readSyncWindowSettings({ db, workspaceId: workspaceId.data });
    const connections = await Promise.all(
      data.map(async (row) => {
        const connection = presentConnection(row);
        // Metadata and synced days only ever come from Meta, so nothing is pending for a CSV-only account.
        if (connectionMode(row.provider) === "csv_only") {
          return { ...connection, pending_hydration_count: 0, last_hydration_note: null, pending_backfill_days: 0, synced_days_count: 0 };
        }
        const [hydration, progress] = await Promise.all([
          readHydrationStatus({ db, workspaceId: workspaceId.data, connectionId: row.id }),
          readSyncProgress({ db, connectionId: row.id, timeZone: row.timezone_name, settings }),
        ]);
        return { ...connection, ...hydration, ...progress };
      }),
    );
    // Only the server reads the login's ids; the role was checked above.
    const pendingRemoval = await readPendingRemoval({ db: createAdminClient(), workspaceId: workspaceId.data });
    return NextResponse.json({
      connections,
      meta_sync_days: settings.syncDays,
      zernio_enabled: isZernioEnabled(),
      zernio_pending_removal: pendingRemoval !== null,
    });
  } catch (error) {
    reportServerError(error, { code: "server_database_error", route: "/api/meta/connections", routeType: "route" });
    return apiError("server_error", "Could not load the status of the connections.");
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const body = await readJson(request, bodySchema);
  if (body.kind === "error") return body.response;
  const input = body.data;
  const { supabase } = auth;

  const manager = await requireManager({ supabase, userId: auth.userId, workspaceId: input.workspace_id });
  if (manager.kind === "error") return manager.response;
  const paused = await requireActiveBilling({ supabase, workspaceId: input.workspace_id });
  if (paused !== null) return paused;

  // Select first, then insert or update: `authenticated` only has column-level
  // INSERT/UPDATE grants here, which an upsert's ON CONFLICT clause can't use.
  const { data: existing, error: findError } = await supabase
    .from("meta_connections")
    .select("id, provider")
    .eq("workspace_id", input.workspace_id)
    .eq("ad_account_id", input.ad_account_id)
    .maybeSingle();
  if (findError) return apiError("server_error", "Could not look up the connection.");

  if (existing !== null) {
    const savedMode = connectionMode(existing.provider);
    if (input.mode === "csv_only" && savedMode === "api") {
      const source = existing.provider === "zernio" ? "is already connected to Meta" : "already has a saved access token";
      return apiError("conflict", `This ad account ${source}. You can import a CSV into it as it is.`, { reason: "api_account_exists" });
    }
    if (input.mode === "api" && savedMode === "csv_only" && input.access_token === undefined) {
      return apiError("invalid_request", "access_token is required to use the Meta API with this account.");
    }
  }

  let connectionId: number;
  let created = false;
  if (existing === null) {
    if (input.mode !== "csv_only" && input.access_token === undefined) {
      return apiError("invalid_request", "access_token is required for a new connection.");
    }
    const { data: inserted, error } = await supabase
      .from("meta_connections")
      .insert({
        workspace_id: input.workspace_id,
        ad_account_id: input.ad_account_id,
        display_name: input.display_name ?? null,
        currency: input.currency ?? null,
      })
      .select("id")
      .single();
    if (error) {
      return error.code === "23505"
        ? apiError("conflict", "This ad account is already connected.")
        : apiError("server_error", "Could not create the connection.");
    }
    connectionId = inserted.id;
    created = true;
  } else {
    connectionId = existing.id;
    const changes = {
      ...(input.display_name !== undefined && { display_name: input.display_name }),
      ...(input.currency !== undefined && { currency: input.currency }),
    };
    if (Object.keys(changes).length > 0) {
      const { error } = await supabase.from("meta_connections").update(changes).eq("id", connectionId);
      if (error) return apiError("server_error", "Could not update the connection.");
    }
  }

  if (input.access_token !== undefined) {
    const { error } = await supabase.rpc("set_meta_token", {
      p_connection_id: connectionId,
      p_token: input.access_token,
      ...(input.token_expires_at !== undefined && { p_expires_at: input.token_expires_at }),
    });
    if (error) {
      if (created) await supabase.from("meta_connections").delete().eq("id", connectionId);
      return apiError("server_error", "Could not save the access token.");
    }
  }
  const replacedZernio = input.access_token !== undefined && existing?.provider === "zernio";
  const removed = replacedZernio
    ? await removePendingLogin({ db: createAdminClient(), workspaceId: input.workspace_id, route: "/api/meta/connections" })
    : null;

  const { data: saved, error: readError } = await supabase
    .from("meta_connections")
    .select(CONNECTION_COLUMNS)
    .eq("id", connectionId)
    .single();
  if (readError) return apiError("server_error", "Saved, but could not read the connection back.");
  return NextResponse.json({ connection: presentConnection(saved), zernio_access_removed: removed }, { status: created ? 201 : 200 });
}
