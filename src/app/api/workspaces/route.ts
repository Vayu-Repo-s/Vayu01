import { NextResponse, type NextRequest } from "next/server";
import { apiError, readJson, requireUser } from "@/lib/api/http";
import { PROMO_COOKIE, clearPromoCookie, promoThrottledResponse } from "@/lib/promo/promo";
import { createWorkspace, createWorkspaceSchema } from "@/lib/workspaces/create";
import { WORKSPACE_COOKIE, listMyWorkspaces, selectWorkspace, setWorkspaceCookie } from "@/lib/workspaces/selection";

/**
 * GET /api/workspaces (any signed-in user)
 *     The caller's own workspaces with their role in each, and which one is
 *     open. `selection` is "preferred" (the cookie names one of them),
 *     "default" (no usable cookie, but there is only one), "choose" (several
 *     and no usable cookie: /select-workspace) or "none" (no workspace).
 *     `selected_workspace_id` is null for "choose" and "none".
 *
 * Responses: 200 { workspaces: [{ id, name, role }], selected_workspace_id,
 * selection }; 401 signed out.
 */
export async function GET(request: NextRequest) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const list = await listMyWorkspaces({ supabase: auth.supabase, userId: auth.userId });
  if (list.kind === "error") return apiError("server_error", "Could not load your workspaces.");
  const selection = selectWorkspace({
    workspaces: list.workspaces,
    preferred: request.cookies.get(WORKSPACE_COOKIE)?.value,
  });
  return NextResponse.json(
    {
      workspaces: list.workspaces,
      selected_workspace_id: "workspace" in selection ? selection.workspace.id : null,
      selection: selection.kind,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * POST /api/workspaces (any signed-in user with a confirmed email)
 *      Body: { name }
 *      Creates a workspace with the caller as owner and selects it. With
 *      billing off there is no limit and no plan. With billing on the first
 *      one starts the caller's only free trial; later ones are covered while
 *      that trial or a plan of theirs is live.
 *      A promo code saved by POST /api/promo/claim gives a new account the
 *      invite's free period instead. It is never swapped for the 3-day trial:
 *      a code that can't be used creates nothing and is forgotten, so the next
 *      try starts the normal trial. With billing off it is just forgotten.
 *
 * Responses: 201 { workspace_id, role: "owner", access, trial_ends_at };
 * 400 invalid body; 401 signed out; 402 billing_required (subscribe in the
 * existing workspace first); 403 reason email_unconfirmed; 409 reason
 * promo_unavailable (with promo_reason invalid | expired | exhausted |
 * revoked) or promo_already_claimed; 429 reason promo_throttled.
 */
export async function POST(request: NextRequest) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const body = await readJson(request, createWorkspaceSchema);
  if (body.kind === "error") return body.response;

  const promoCode = request.cookies.get(PROMO_COOKIE)?.value;
  const result = await createWorkspace({
    userId: auth.userId,
    name: body.data.name,
    promoCode,
    requestHeaders: request.headers,
  });
  switch (result.kind) {
    case "created": {
      const response = NextResponse.json(
        { workspace_id: result.workspaceId, role: "owner", access: result.access, trial_ends_at: result.trialEndsAt },
        { status: 201, headers: { "Cache-Control": "no-store" } },
      );
      setWorkspaceCookie({ request, response, workspaceId: result.workspaceId });
      if (promoCode !== undefined) clearPromoCookie({ request, response });
      return response;
    }
    case "promo_unavailable": {
      const response = apiError("conflict", "This invite can't be used anymore. Nothing was created.", {
        reason: "promo_unavailable",
        promo_reason: result.reason,
      });
      clearPromoCookie({ request, response });
      return response;
    }
    case "promo_already_claimed": {
      const response = apiError("conflict", "This invite is for new accounts. Yours already had a free period or a plan.", {
        reason: "promo_already_claimed",
      });
      clearPromoCookie({ request, response });
      return response;
    }
    case "promo_throttled":
      return promoThrottledResponse();
    case "email_unconfirmed":
      return apiError("forbidden", "Confirm your email first.", { reason: "email_unconfirmed" });
    case "billing_required":
      return apiError("billing_required", "Your trial or plan has ended. Subscribe in your workspace to add another.");
    case "invalid_name":
      return apiError("invalid_request", "Enter a workspace name of 1 to 120 characters.");
    case "error":
      return apiError("server_error", "Could not create the workspace.");
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}
