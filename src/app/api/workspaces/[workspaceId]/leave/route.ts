import { NextResponse, type NextRequest } from "next/server";
import { apiError, crossOriginError, requireWorkspaceMember } from "@/lib/api/http";
import { forgetWorkspace, leaveErrorResponse, nextWorkspaceId, parseLeftWorkspace } from "@/lib/workspaces/lifecycle";

/**
 * POST /api/workspaces/:workspaceId/leave (any member; no body)
 *      Ends the caller's own membership. A linked editor profile stays, with
 *      its history, linked to nobody. Also works while the workspace is paused.
 *
 * Responses: 200 { left: true, workspace_id, role, unlinked_editor_id,
 * next_workspace_id }; 404 not a member; 422 reason last_owner_required or
 * active_billing_payer.
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function POST(request: NextRequest, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const access = await requireWorkspaceMember((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, userId, workspaceId } = access.ctx;

  const { data, error } = await supabase.rpc("leave_workspace", { p_workspace_id: workspaceId });
  if (error) return leaveErrorResponse(error);
  const left = parseLeftWorkspace(data);
  if (left === null) return apiError("server_error", "Could not confirm that you left. Reload the page.");

  const response = NextResponse.json({
    left: true,
    ...left,
    next_workspace_id: await nextWorkspaceId({ request, supabase, userId, goneId: workspaceId }),
  });
  forgetWorkspace({ request, response, goneId: workspaceId });
  return response;
}
