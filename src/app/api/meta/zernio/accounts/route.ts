import { requireActiveBilling } from "@/lib/billing/guard";
import { NextResponse, type NextRequest } from "next/server";
import { apiError, parseId, requireManager, requireUser } from "@/lib/api/http";
import { createAdminClient } from "@/lib/supabase/admin";
import { readZernioBinding } from "@/lib/zernio/binding";
import { createZernioClient } from "@/lib/zernio/client";
import { getZernioApiKey, zernioDisabledResponse } from "@/lib/zernio/env";
import { zernioErrorResponse } from "@/lib/zernio/responses";

/**
 * GET /api/meta/zernio/accounts?workspace_id=1 (Owner/Admin)
 * The ad accounts the workspace's own Meta login can read:
 * 200 { connected, accounts: [{ id, name, currency, account_status,
 *   selectable, already_connected, connection: { id, provider } | null }] }
 * `connected: false` (no accounts) means nobody signed in yet. `connection` is
 * this workspace's row for the ad account, `already_connected` when that row
 * uses Connect Meta. 409 `zernio_reconnect_required`: sign in again.
 */
export async function GET(request: NextRequest) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const workspaceId = parseId(request.nextUrl.searchParams.get("workspace_id"));
  if (workspaceId === null) return apiError("invalid_request", "workspace_id is required.");
  const { supabase, userId } = auth;
  const manager = await requireManager({ supabase, userId, workspaceId });
  if (manager.kind === "error") return manager.response;
  const denied = await requireActiveBilling({ supabase, workspaceId });
  if (denied) return denied;
  const apiKey = getZernioApiKey();
  if (apiKey === null) return zernioDisabledResponse();

  try {
    const binding = await readZernioBinding({ db: createAdminClient(), workspaceId });
    if (binding === null || binding.accountId === null) return NextResponse.json({ connected: false, accounts: [] });

    const { data: rows, error } = await supabase
      .from("meta_connections")
      .select("id, ad_account_id, provider")
      .eq("workspace_id", workspaceId);
    if (error) return apiError("server_error", "Could not load connections.");
    const connections = new Map(rows.map((row) => [row.ad_account_id, { id: row.id, provider: row.provider }]));

    const accounts = await createZernioClient({ apiKey }).listAdAccounts(binding.accountId);
    return NextResponse.json({
      connected: true,
      accounts: accounts.map((account) => {
        const connection = connections.get(account.id) ?? null;
        return {
          id: account.id,
          name: account.name,
          currency: account.currency,
          account_status: account.accountStatus,
          selectable: account.selectable,
          already_connected: connection?.provider === "zernio",
          connection,
        };
      }),
    });
  } catch (error) {
    return zernioErrorResponse({ error, route: "/api/meta/zernio/accounts" });
  }
}
