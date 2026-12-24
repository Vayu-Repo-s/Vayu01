import { NextResponse, type NextRequest } from "next/server";
import { apiError, crossOriginError, requireWorkspaceManager } from "@/lib/api/http";
import { memberErrorResponse, parseMemberId, parseRemovedMember } from "@/lib/workspaces/member-removal";

/**
 * DELETE /api/workspaces/:workspaceId/members/:userId
 *        Takes a person's access away. An Owner may remove anyone, an Admin
 *        editors only; the last Owner can't be removed, nor whoever pays for
 *        the workspace's plan until that plan has ended. A linked editor
 *        profile stays, with its history, linked to nobody. Also works while
 *        the workspace is paused.
 *
 * Responses: 200 { removed: true, user_id, role, unlinked_editor_id };
 * 403 reason member_owner_only; 404 no such member; 422 reason
 * last_owner_required or active_billing_payer.
 */

type Context = { params: Promise<{ workspaceId: string; userId: string }> };

export async function DELETE(request: NextRequest, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const raw = await params;
  const access = await requireWorkspaceManager(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const memberId = parseMemberId(raw.userId);
  if (memberId === null) return apiError("not_found", "Member not found.");

  const { data, error } = await supabase.rpc("remove_workspace_member", { p_workspace_id: workspaceId, p_user_id: memberId });
  if (error) return memberErrorResponse(error);
  const member = parseRemovedMember(data);
  if (member === null) return apiError("server_error", "Could not confirm the removal. Reload the page.");
  return NextResponse.json({ removed: true, ...member });
}
