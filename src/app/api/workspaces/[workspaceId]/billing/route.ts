import { NextResponse } from "next/server";
import { apiError, requireWorkspaceMember } from "@/lib/api/http";
import { isBillingEnabled } from "@/lib/billing/config";
import { getBillingState } from "@/lib/billing/state";

type Context = { params: Promise<{ workspaceId: string }> };

/**
 * GET /api/workspaces/[workspaceId]/billing (any active member; outsiders 404)
 *     Billing off:  { enabled: false, access: "full" }
 *     Editor:       { enabled: true, access } and nothing else
 *     Owner/Admin:  { enabled: true, access, status, trial_ends_at, trial_source,
 *                     current_period_end, cancel_at_period_end, can_manage: true,
 *                     can_subscribe, has_portal, billed_in_other_workspace }
 * `status` is null for a workspace that was never billed. `trial_source` is
 * "promo" when the free period comes from a promo invite, "standard" for the
 * 3-day trial and null for a workspace that was never billed. With
 * `billed_in_other_workspace`, the status and dates are those of the plan
 * that covers this one. `can_subscribe` is true for an Owner only.
 * `has_portal` is true only for the Owner who paid for this workspace's own
 * plan: false for an Admin, for another Owner and on a covered workspace.
 */
export async function GET(_request: Request, { params }: Context) {
  const auth = await requireWorkspaceMember((await params).workspaceId);
  if (auth.kind === "error") return auth.response;
  const headers = { "Cache-Control": "no-store" };
  if (!isBillingEnabled()) return NextResponse.json({ enabled: false, access: "full" }, { headers });

  const state = await getBillingState(auth.ctx);
  switch (state.kind) {
    case "manager": {
      const { billing } = state;
      return NextResponse.json(
        {
          enabled: true,
          access: billing.access,
          status: billing.status,
          trial_ends_at: billing.trial_ends_at,
          trial_source: billing.trial_source,
          current_period_end: billing.current_period_end,
          cancel_at_period_end: billing.cancel_at_period_end,
          can_manage: true,
          can_subscribe: auth.ctx.role === "owner",
          has_portal: billing.has_portal && auth.ctx.role === "owner",
          billed_in_other_workspace: billing.billed_in_other_workspace,
        },
        { headers },
      );
    }
    case "editor":
      return NextResponse.json({ enabled: true, access: state.access }, { headers });
    case "not_found":
      return apiError("not_found", "Workspace not found.");
    case "error":
      return apiError("server_error", "Could not load the workspace's plan.");
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
}
