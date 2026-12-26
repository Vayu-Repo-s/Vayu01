import { NextResponse, type NextRequest } from "next/server";
import { apiError, crossOriginError, requireWorkspaceMember } from "@/lib/api/http";
import { lifecycleErrorResponse, parsePromotedOwner } from "@/lib/workspaces/lifecycle";
import { parseMemberId } from "@/lib/workspaces/member-removal";

/**
 * POST /api/workspaces/:workspaceId/members/:userId/promote (Owner only; no body)
 *      Makes an admin an owner, next to the owners there are. Also works while
 *      the workspace is paused, so its only owner can hand it over.
 *
 * Responses: 200 { promoted: true, user_id, role: "owner" }; 403 reason
 * member_owner_only; 404 no such member; 422 reason member_not_admin.
 */

type Context = { params: Promise<{ workspaceId: string; userId: string }> };

export async function POST(request: NextRequest, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const raw = await params;
  const access = await requireWorkspaceMember(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const memberId = parseMemberId(raw.userId);
  if (memberId === null) return apiError("not_found", "Member not found.");

  // The function checks that the caller is an owner, under its lock.
  const { data, error } = await supabase.rpc("promote_workspace_owner", { p_workspace_id: workspaceId, p_user_id: memberId });
  if (error) return lifecycleErrorResponse({ error, fallbackMessage: "Could not make this person an owner." });
  const promoted = parsePromotedOwner(data);
  if (promoted === null) return apiError("server_error", "Could not confirm the change. Reload the page.");
  return NextResponse.json({ promoted: true, ...promoted });
}
