import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { apiError, readJson, requireManager, requireUser } from "@/lib/api/http";
import { requireActiveBilling } from "@/lib/billing/guard";
import { CONNECTION_COLUMNS, presentConnection } from "@/lib/meta/connection-mode";
import { reportServerError } from "@/lib/monitoring/posthog-server";
import { createAdminClient } from "@/lib/supabase/admin";
import { readZernioBinding } from "@/lib/zernio/binding";
import { createZernioClient } from "@/lib/zernio/client";
import { getZernioApiKey, zernioDisabledResponse } from "@/lib/zernio/env";
import { zernioErrorResponse } from "@/lib/zernio/responses";

/**
 * POST /api/meta/zernio/connect (Owner/Admin): use the workspace's Meta login
 * for one ad account.
 * Body: { workspace_id, ad_account_id: "act_123" }
 *
 * 201 { connection } for a new account; 200 when the workspace had it already:
 * its history stays and a pasted token is deleted. It doesn't start a sync.
 * 422 `ad_account_unavailable` when the login can't read the account; 409
 * `zernio_not_connected`, `sync_running` or `currency_mismatch` (also when the
 * history has a currency and Zernio doesn't tell the account's).
 */
const bodySchema = z.strictObject({
  workspace_id: z.coerce.number().int().positive(),
  ad_account_id: z.string().regex(/^act_\d{1,30}$/, 'ad_account_id must look like "act_1234567890"'),
});
const ROUTE = "/api/meta/zernio/connect";

const notConnected = () =>
  apiError("conflict", "Sign in with Connect Meta first.", { reason: "zernio_not_connected" });

export async function POST(request: NextRequest) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const body = await readJson(request, bodySchema);
  if (body.kind === "error") return body.response;
  const { supabase, userId } = auth;
  const { workspace_id: workspaceId, ad_account_id: adAccountId } = body.data;

  const manager = await requireManager({ supabase, userId, workspaceId });
  if (manager.kind === "error") return manager.response;
  const paused = await requireActiveBilling({ supabase, workspaceId });
  if (paused !== null) return paused;
  const apiKey = getZernioApiKey();
  if (apiKey === null) return zernioDisabledResponse();

  const db = createAdminClient();
  try {
    const binding = await readZernioBinding({ db, workspaceId });
    if (binding === null || binding.accountId === null) return notConnected();

    // Asked again here: the picker's list is only what the browser says it saw.
    const account = await createZernioClient({ apiKey }).findAdAccount({ accountId: binding.accountId, adAccountId });
    if (account === null || !account.selectable) {
      return apiError("unprocessable", "The connected Meta login can't read this ad account.", { reason: "ad_account_unavailable" });
    }

    const { data, error } = await db.rpc("connect_zernio_ad_account", {
      p_workspace_id: workspaceId,
      p_zernio_account_id: binding.accountId,
      p_ad_account_id: adAccountId,
      ...(account.name !== null && { p_display_name: account.name.slice(0, 120) }),
      ...(account.currency !== null && { p_currency: account.currency }),
      ...(account.timezoneName !== null && { p_timezone_name: account.timezoneName }),
    });
    if (error) {
      switch (error.hint) {
        case "zernio_not_connected":
          return notConnected();
        case "sync_running":
          return apiError("conflict", "A sync is running for this ad account. Try again when it has finished.", { reason: "sync_running" });
        case "currency_mismatch":
          return apiError("conflict", "This ad account's saved history is in another currency, or Meta didn't say which one it uses.", { reason: "currency_mismatch" });
        default:
          reportServerError(error, { code: "zernio_connect_failed", route: ROUTE, routeType: "route" });
          return apiError("server_error", "Could not connect the ad account.");
      }
    }
    const result = data[0];
    if (result === undefined) return apiError("server_error", "Could not connect the ad account.");

    const { data: saved, error: readError } = await supabase
      .from("meta_connections")
      .select(CONNECTION_COLUMNS)
      .eq("id", result.connection_id)
      .single();
    if (readError) return apiError("server_error", "Connected, but could not read the connection back.");
    return NextResponse.json({ connection: presentConnection(saved) }, { status: result.created ? 201 : 200 });
  } catch (error) {
    return zernioErrorResponse({ error, route: ROUTE });
  }
}
