import { NextResponse } from "next/server";
import { readAccountStatus } from "@/lib/account/deletion";
import { requireUser } from "@/lib/api/http";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * GET /api/account/deletion-status (any signed-in user, also without a workspace)
 *     What the account deletion dialog shows: the caller's own account only.
 *
 * Responses: 200 { email, providers, has_password, can_delete, blockers:
 * { sole_owner_workspaces, active_billing_workspaces }, recent_auth_ok }.
 * Each blocker is a list of { id, name }. `recent_auth_ok` means this session
 * started within the last 15 minutes, so no password is needed.
 */
export async function GET() {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const account = await readAccountStatus({
    admin: createAdminClient(),
    supabase: auth.supabase,
    userId: auth.userId,
    route: "/api/account/deletion-status",
  });
  if (account.kind === "error") return account.response;
  const { signed_in_recently: recentAuthOk, blockers, ...status } = account.status;
  return NextResponse.json(
    {
      ...status,
      can_delete: blockers.sole_owner_workspaces.length === 0 && blockers.active_billing_workspaces.length === 0,
      blockers,
      recent_auth_ok: recentAuthOk,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
