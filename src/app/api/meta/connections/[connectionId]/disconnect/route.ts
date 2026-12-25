import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { apiError, findManageableConnection, parseId, readOptionalJson, requireUser } from "@/lib/api/http";
import { CONNECTION_COLUMNS, presentConnection } from "@/lib/meta/connection-mode";
import { reportServerError } from "@/lib/monitoring/posthog-server";
import { createAdminClient } from "@/lib/supabase/admin";
import { removePendingLogin } from "@/lib/zernio/removal";

/**
 * POST /api/meta/connections/:connectionId/disconnect (Owner/Admin)
 * Stops reading an ad account from Meta. A pasted token is deleted; with the
 * workspace's last Connect Meta account, its Facebook login is removed too.
 * The account becomes CSV-only and keeps all its ads and metrics. Also works
 * while the workspace is paused, since it only takes access away.
 * Body (optional): { workspace_id? }
 *
 * 200 { connection, zernio_access_removed }: true or false when a login had to
 * be removed (false: Zernio didn't confirm; POST /api/meta/zernio/remove-access
 * retries), else null.
 * 409 `sync_running`.
 */
const bodySchema = z.strictObject({ workspace_id: z.coerce.number().int().positive().optional() });
const ROUTE = "/api/meta/connections/[connectionId]/disconnect";

type Context = { params: Promise<{ connectionId: string }> };

export async function POST(request: NextRequest, { params }: Context) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const body = await readOptionalJson(request, bodySchema);
  if (body.kind === "error") return body.response;
  const connectionId = parseId((await params).connectionId);
  if (connectionId === null) return apiError("not_found", "Connection not found.");
  const found = await findManageableConnection(auth.supabase, connectionId, body.data.workspace_id);
  if (found.kind === "error") return found.response;
  const workspaceId = found.connection.workspace_id;

  const db = createAdminClient();
  const { data, error } = await db.rpc("disconnect_meta_connection", { p_workspace_id: workspaceId, p_connection_id: connectionId });
  if (error) {
    if (error.code === "P0002") return apiError("not_found", "Connection not found.");
    if (error.hint === "sync_running") {
      return apiError("conflict", "A sync is running for this ad account. Try again when it has finished.", { reason: "sync_running" });
    }
    reportServerError(error, { code: "zernio_disconnect_failed", route: ROUTE, routeType: "route" });
    return apiError("server_error", "Could not disconnect the ad account.");
  }
  const letGo = (data[0]?.removing_account_id ?? null) !== null;
  const removed = letGo ? await removePendingLogin({ db, workspaceId, route: ROUTE }) : null;

  const { data: saved, error: readError } = await auth.supabase
    .from("meta_connections")
    .select(CONNECTION_COLUMNS)
    .eq("id", connectionId)
    .single();
  if (readError) return apiError("server_error", "Disconnected, but could not read the connection back.");
  return NextResponse.json({ connection: presentConnection(saved), zernio_access_removed: removed });
}
